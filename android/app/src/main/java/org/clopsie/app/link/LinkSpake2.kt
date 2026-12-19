package org.clopsie.app.link

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * RFC 9382 SPAKE2 (P-256-SHA256-HKDF-HMAC) with confirmation MACs and an
 * optional numeric SAS. Wire-compatible with packages/link-core/src/spake2.ts
 * and the shared conformance vectors in spake2.json.
 */

class PairingException(message: String) : Exception(message)

const val SPAKE2_CIPHERSUITE = "SPAKE2-P256-SHA256-HKDF-HMAC"
const val SPAKE2_M_HEX = "02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f"
const val SPAKE2_N_HEX = "03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49"

data class P256Point(
    val x: BigInteger,
    val y: BigInteger,
    val infinity: Boolean = false,
) {
    companion object {
        val INFINITY = P256Point(BigInteger.ZERO, BigInteger.ZERO, infinity = true)
    }
}

/** Minimal P-256 arithmetic for SPAKE2 (no external crypto dependency). */
object P256 {
    val P: BigInteger = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
    val A: BigInteger = P.subtract(BigInteger.valueOf(3))
    val B: BigInteger = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)
    val ORDER: BigInteger = BigInteger("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", 16)
    val GENERATOR = P256Point(
        BigInteger("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", 16),
        BigInteger("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", 16),
    )

    fun isOnCurve(point: P256Point): Boolean {
        if (point.infinity) return false
        if (point.x.signum() < 0 || point.x >= P || point.y.signum() < 0 || point.y >= P) return false
        val left = point.y.multiply(point.y).mod(P)
        val right = point.x.multiply(point.x).multiply(point.x)
            .add(A.multiply(point.x))
            .add(B)
            .mod(P)
        return left == right
    }

    fun add(left: P256Point, right: P256Point): P256Point {
        if (left.infinity) return right
        if (right.infinity) return left
        if (left.x == right.x) {
            if (left.y.add(right.y).mod(P) == BigInteger.ZERO) return P256Point.INFINITY
            val numerator = left.x.multiply(left.x).multiply(BigInteger.valueOf(3)).add(A).mod(P)
            val denominator = left.y.multiply(BigInteger.valueOf(2)).mod(P)
            val lambda = numerator.multiply(denominator.modInverse(P)).mod(P)
            val x3 = lambda.multiply(lambda).subtract(left.x).subtract(right.x).mod(P)
            val y3 = lambda.multiply(left.x.subtract(x3)).subtract(left.y).mod(P)
            return P256Point(x3, y3)
        }
        val numerator = right.y.subtract(left.y).mod(P)
        val denominator = right.x.subtract(left.x).mod(P)
        val lambda = numerator.multiply(denominator.modInverse(P)).mod(P)
        val x3 = lambda.multiply(lambda).subtract(left.x).subtract(right.x).mod(P)
        val y3 = lambda.multiply(left.x.subtract(x3)).subtract(left.y).mod(P)
        return P256Point(x3, y3)
    }

    fun negate(point: P256Point): P256Point =
        if (point.infinity) point else P256Point(point.x, point.y.negate().mod(P))

    fun subtract(left: P256Point, right: P256Point): P256Point = add(left, negate(right))

    fun multiply(scalar: BigInteger, point: P256Point): P256Point {
        if (scalar.signum() <= 0 || point.infinity) return P256Point.INFINITY
        var k = scalar.mod(ORDER)
        if (k == BigInteger.ZERO) return P256Point.INFINITY
        var result = P256Point.INFINITY
        var addend = point
        while (k.signum() > 0) {
            if (k.testBit(0)) result = add(result, addend)
            addend = add(addend, addend)
            k = k.shiftRight(1)
        }
        return result
    }

    fun encodeUncompressed(point: P256Point): ByteArray {
        if (point.infinity) throw PairingException("SPAKE2 share is the point at infinity")
        val out = ByteArray(65)
        out[0] = 0x04
        System.arraycopy(fixedBytes(point.x, 32), 0, out, 1, 32)
        System.arraycopy(fixedBytes(point.y, 32), 0, out, 33, 32)
        return out
    }

    fun decodeUncompressed(bytes: ByteArray, label: String): P256Point {
        if (bytes.size != 65 || (bytes[0].toInt() and 0xFF) != 0x04) {
            throw PairingException("$label must be a 65-byte uncompressed SEC1 P-256 point")
        }
        val x = BigInteger(1, bytes.copyOfRange(1, 33))
        val y = BigInteger(1, bytes.copyOfRange(33, 65))
        val point = P256Point(x, y)
        if (!isOnCurve(point)) throw PairingException("$label is not a valid P-256 point")
        return point
    }

    fun decodeCompressed(hex: String, label: String): P256Point {
        val bytes = hexToBytes(hex, label)
        if (bytes.size != 33) throw PairingException("$label must be a 33-byte compressed P-256 point")
        val prefix = bytes[0].toInt() and 0xFF
        if (prefix != 0x02 && prefix != 0x03) throw PairingException("$label is not a valid P-256 point")
        val x = BigInteger(1, bytes.copyOfRange(1, 33))
        if (x >= P) throw PairingException("$label is not a valid P-256 point")
        val rhs = x.multiply(x).multiply(x).add(A.multiply(x)).add(B).mod(P)
        var y = rhs.modPow(P.add(BigInteger.ONE).shiftRight(2), P)
        if (y.multiply(y).mod(P) != rhs) throw PairingException("$label is not a valid P-256 point")
        val wantOdd = prefix == 0x03
        if (y.testBit(0) != wantOdd) y = P.subtract(y).mod(P)
        val point = P256Point(x, y)
        if (!isOnCurve(point)) throw PairingException("$label is not a valid P-256 point")
        return point
    }

    internal fun fixedBytes(value: BigInteger, length: Int): ByteArray {
        if (value.signum() < 0) throw IllegalArgumentException("negative integer")
        val raw = value.toByteArray()
        val out = ByteArray(length)
        if (raw.size == length) {
            System.arraycopy(raw, 0, out, 0, length)
        } else if (raw.size == length + 1 && raw[0] == 0.toByte()) {
            System.arraycopy(raw, 1, out, 0, length)
        } else if (raw.size < length) {
            System.arraycopy(raw, 0, out, length - raw.size, raw.size)
        } else {
            throw IllegalArgumentException("integer does not fit in $length bytes")
        }
        return out
    }
}

fun bytesToHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

fun hexToBytes(hex: String, label: String = "hex"): ByteArray {
    val clean = hex.trim()
    if (clean.length % 2 != 0 || !clean.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
        throw PairingException("$label must be hexadecimal bytes")
    }
    val out = ByteArray(clean.length / 2)
    for (index in out.indices) {
        out[index] = clean.substring(index * 2, index * 2 + 2).toInt(16).toByte()
    }
    return out
}

data class Spake2KeyResult(
    val sharedKey: ByteArray,
    val keHex: String,
    val kaHex: String,
    val kcAHex: String,
    val kcBHex: String,
    val transcript: ByteArray,
    val transcriptHex: String,
    val hashTranscriptHex: String,
    val confirmA: ByteArray,
    val confirmAHex: String,
    val confirmB: ByteArray,
    val confirmBHex: String,
    val sas: String,
    val pAHex: String,
    val pBHex: String,
    val kHex: String,
)

object LinkSpake2 {
    const val PASSWORD_DOMAIN = "clopsie-link/spake2/p256/password/v1\u0000"
    const val SAS_DOMAIN = "clopsie-link/spake2/sas/v1\u0000"
    const val PAIRING_AAD_PREFIX = "clopsie-link/spake2/pairing/v1\u0000"

    internal val fixedM: P256Point by lazy { P256.decodeCompressed(SPAKE2_M_HEX, "SPAKE2 M") }
    internal val fixedN: P256Point by lazy { P256.decodeCompressed(SPAKE2_N_HEX, "SPAKE2 N") }

    fun derivePasswordScalar(password: String): BigInteger {
        if (password.isEmpty()) throw PairingException("pairing code or secret must not be empty")
        val digest = sha256(PASSWORD_DOMAIN.toByteArray(Charsets.UTF_8), password.toByteArray(Charsets.UTF_8))
        val value = BigInteger(1, digest).mod(P256.ORDER)
        return if (value == BigInteger.ZERO) BigInteger.ONE else value
    }

    fun pairingAad(clientFingerprint: String, hostFingerprint: String): String {
        val client = LinkCrypto.normalizeFingerprint(clientFingerprint)
        val host = LinkCrypto.normalizeFingerprint(hostFingerprint)
        return "$PAIRING_AAD_PREFIX$client\u0000$host"
    }

    fun deriveSas(sharedKey: ByteArray, digits: Int = 6): String {
        if (digits !in 4..12) throw PairingException("SAS digits must be between 4 and 12")
        if (sharedKey.size < 8) throw PairingException("SPAKE2 shared key is too short")
        val digest = sha256(SAS_DOMAIN.toByteArray(Charsets.UTF_8), sharedKey)
        var value = 0L
        for (index in 0 until 4) value = (value shl 8) or (digest[index].toLong() and 0xFFL)
        var modulus = 1L
        repeat(digits) { modulus *= 10L }
        return (value % modulus).toString().padStart(digits, '0')
    }

    fun isValidSas(value: String, digits: Int = 6): Boolean = Regex("^\\d{$digits}$").matches(value)

    fun verifySas(expected: String, actual: String): Boolean {
        if (!Regex("^\\d{4,12}$").matches(expected)) return false
        if (expected.length != actual.length || !actual.all { it in '0'..'9' }) return false
        val left = sha256(expected.toByteArray(Charsets.UTF_8))
        val right = sha256(actual.toByteArray(Charsets.UTF_8))
        return MessageDigest.isEqual(left, right)
    }

    internal fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    internal fun sha256(vararg parts: ByteArray): ByteArray {
        val digest = MessageDigest.getInstance("SHA-256")
        for (part in parts) digest.update(part)
        return digest.digest()
    }

    internal fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val saltBytes = if (salt.isEmpty()) ByteArray(32) else salt
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(saltBytes, "HmacSHA256"))
        val prk = mac.doFinal(ikm)
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        val out = ByteArrayOutputStream()
        var previous = ByteArray(0)
        var counter = 1
        while (out.size() < length) {
            mac.reset()
            mac.update(previous)
            mac.update(info)
            mac.update(counter.toByte())
            previous = mac.doFinal()
            out.write(previous)
            counter += 1
        }
        return out.toByteArray().copyOf(length)
    }
}

/**
 * One side of a SPAKE2 exchange. Construct with role "A" (client, uses M) or
 * role "B" (host, uses N), send [messageHex], then call [finish] with the
 * peer's share to derive keys, confirmation MACs, and the numeric SAS.
 */
class Spake2Session(
    val role: String,
    password: String? = null,
    val identityA: String,
    val identityB: String,
    aad: ByteArray = ByteArray(0),
    passwordScalar: BigInteger? = null,
    ephemeralScalar: BigInteger? = null,
    random: (Int) -> ByteArray = { length -> ByteArray(length).also { SecureRandom().nextBytes(it) } },
) {
    private val w: BigInteger
    private val ephemeral: BigInteger
    private val pShare: ByteArray
    private val aadBytes: ByteArray = aad.copyOf()
    private var keyResult: Spake2KeyResult? = null
    private var finished = false

    init {
        if (role != "A" && role != "B") throw PairingException("SPAKE2 role must be A or B")
        w = when {
            passwordScalar != null -> {
                if (passwordScalar <= BigInteger.ZERO || passwordScalar >= P256.ORDER) {
                    throw PairingException("SPAKE2 password scalar is outside the P-256 subgroup range")
                }
                passwordScalar
            }
            password != null -> LinkSpake2.derivePasswordScalar(password)
            else -> throw PairingException("SPAKE2 requires a password, secret, or passwordScalar")
        }
        ephemeral = if (ephemeralScalar != null) {
            if (ephemeralScalar <= BigInteger.ZERO || ephemeralScalar >= P256.ORDER) {
                throw PairingException("SPAKE2 ephemeral scalar is outside the P-256 subgroup range")
            }
            ephemeralScalar
        } else {
            randomScalar(random)
        }
        val blindBase = if (role == "A") LinkSpake2.fixedM else LinkSpake2.fixedN
        val blind = P256.multiply(w, blindBase)
        val share = P256.add(P256.multiply(ephemeral, P256.GENERATOR), blind)
        if (share.infinity) throw PairingException("SPAKE2 share is the point at infinity")
        pShare = P256.encodeUncompressed(share)
    }

    val message: ByteArray
        get() = pShare.copyOf()

    val messageHex: String
        get() = bytesToHex(pShare)

    val result: Spake2KeyResult
        get() = keyResult ?: throw PairingException("SPAKE2 has not been completed")

    val sas: String
        get() = result.sas

    fun finish(peerMessageHex: String): Spake2KeyResult =
        finish(hexToBytes(peerMessageHex, "peer SPAKE2 share"))

    fun finish(peerMessage: ByteArray): Spake2KeyResult {
        if (finished) throw PairingException("SPAKE2 session already completed")
        val peerBytes = peerMessage.copyOf()
        val peerPoint = P256.decodeUncompressed(peerBytes, "peer SPAKE2 share")
        val peerBlindBase = if (role == "A") LinkSpake2.fixedN else LinkSpake2.fixedM
        val peerBlind = P256.multiply(w, peerBlindBase)
        val unblinded = P256.subtract(peerPoint, peerBlind)
        if (unblinded.infinity) throw PairingException("peer SPAKE2 share is invalid")
        val sharedPoint = P256.multiply(ephemeral, unblinded)
        if (sharedPoint.infinity) throw PairingException("SPAKE2 shared point is the point at infinity")
        val kBytes = P256.encodeUncompressed(sharedPoint)
        val pA = if (role == "A") pShare else peerBytes
        val pB = if (role == "A") peerBytes else pShare

        val aBytes = identityA.toByteArray(Charsets.UTF_8)
        val bBytes = identityB.toByteArray(Charsets.UTF_8)
        val wBytes = P256.fixedBytes(w, 32)
        val transcript = ByteArrayOutputStream().apply {
            writeLength(aBytes.size)
            write(aBytes)
            writeLength(bBytes.size)
            write(bBytes)
            writeLength(pA.size)
            write(pA)
            writeLength(pB.size)
            write(pB)
            writeLength(kBytes.size)
            write(kBytes)
            writeLength(wBytes.size)
            write(wBytes)
        }.toByteArray()

        val transcriptHash = LinkSpake2.sha256(transcript)
        val ke = transcriptHash.copyOfRange(0, 16)
        val ka = transcriptHash.copyOfRange(16, 32)
        val info = "ConfirmationKeys".toByteArray(Charsets.US_ASCII) + aadBytes
        val derived = LinkSpake2.hkdfSha256(ka, ByteArray(0), info, 32)
        val kcA = derived.copyOfRange(0, 16)
        val kcB = derived.copyOfRange(16, 32)
        val confirmA = LinkSpake2.hmacSha256(kcA, transcript)
        val confirmB = LinkSpake2.hmacSha256(kcB, transcript)
        val result = Spake2KeyResult(
            sharedKey = ke,
            keHex = bytesToHex(ke),
            kaHex = bytesToHex(ka),
            kcAHex = bytesToHex(kcA),
            kcBHex = bytesToHex(kcB),
            transcript = transcript,
            transcriptHex = bytesToHex(transcript),
            hashTranscriptHex = bytesToHex(transcriptHash),
            confirmA = confirmA,
            confirmAHex = bytesToHex(confirmA),
            confirmB = confirmB,
            confirmBHex = bytesToHex(confirmB),
            sas = LinkSpake2.deriveSas(ke),
            pAHex = bytesToHex(pA),
            pBHex = bytesToHex(pB),
            kHex = bytesToHex(kBytes),
        )
        keyResult = result
        finished = true
        return result
    }

    fun ownConfirmationHex(): String =
        if (role == "A") result.confirmAHex else result.confirmBHex

    fun verifyPeerConfirmation(macHex: String): Boolean {
        val expected = if (role == "A") result.confirmB else result.confirmA
        return constantTimeMacEquals(expected, macHex)
    }

    fun verifyConfirmation(fromRole: String, macHex: String): Boolean {
        val expected = when (fromRole) {
            "A" -> result.confirmA
            "B" -> result.confirmB
            else -> return false
        }
        return constantTimeMacEquals(expected, macHex)
    }

    fun verifySas(expected: String): Boolean = LinkSpake2.verifySas(expected, result.sas)

    fun requireSas(expected: String) {
        if (!verifySas(expected)) {
            throw PairingException("SAS mismatch: the paired devices derived different short authentication strings")
        }
    }

    private fun constantTimeMacEquals(expected: ByteArray, macHex: String): Boolean {
        val provided = try {
            hexToBytes(macHex, "confirmation MAC")
        } catch (_: Exception) {
            return false
        }
        return provided.size == expected.size && MessageDigest.isEqual(expected, provided)
    }

    private fun randomScalar(random: (Int) -> ByteArray): BigInteger {
        for (attempt in 0 until 1024) {
            val bytes = random(32)
            if (bytes.size != 32) throw PairingException("random source returned the wrong length")
            val value = BigInteger(1, bytes)
            if (value > BigInteger.ZERO && value < P256.ORDER) return value
        }
        throw PairingException("could not generate a uniform SPAKE2 scalar")
    }

    private fun ByteArrayOutputStream.writeLength(length: Int) {
        var value = length.toLong()
        repeat(8) {
            write((value and 0xFFL).toInt())
            value = value ushr 8
        }
    }
}
