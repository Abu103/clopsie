package org.clopsie.app.link

import org.clopsie.app.core.Hashes
import java.io.ByteArrayInputStream
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.net.ssl.SSLContext
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager
import java.net.Socket

class LinkTlsException(message: String) : Exception(message)

data class LinkIdentity(
    val privateKey: PrivateKey,
    val certificate: X509Certificate,
    val certDer: ByteArray,
    val fingerprint: String,
)

/** Minimal DER encoder for the self-signed device certificate. */
object Der {
    fun encodeLength(length: Int): ByteArray {
        require(length >= 0) { "negative length" }
        if (length < 0x80) return byteArrayOf(length.toByte())
        var value = length
        val bytes = ArrayList<Byte>()
        while (value > 0) {
            bytes.add((value and 0xFF).toByte())
            value = value ushr 8
        }
        bytes.reverse()
        val out = ByteArray(bytes.size + 1)
        out[0] = (0x80 or bytes.size).toByte()
        for (index in bytes.indices) out[index + 1] = bytes[index]
        return out
    }

    fun tlv(tag: Int, content: ByteArray): ByteArray {
        val length = encodeLength(content.size)
        val out = ByteArray(1 + length.size + content.size)
        out[0] = tag.toByte()
        System.arraycopy(length, 0, out, 1, length.size)
        System.arraycopy(content, 0, out, 1 + length.size, content.size)
        return out
    }

    fun concat(parts: List<ByteArray>): ByteArray {
        val total = parts.sumOf { it.size }
        val out = ByteArray(total)
        var offset = 0
        for (part in parts) {
            System.arraycopy(part, 0, out, offset, part.size)
            offset += part.size
        }
        return out
    }

    fun sequence(vararg parts: ByteArray): ByteArray = tlv(0x30, concat(parts.toList()))

    fun set(vararg parts: ByteArray): ByteArray = tlv(0x31, concat(parts.toList()))

    fun integer(bytes: ByteArray): ByteArray {
        var start = 0
        while (start < bytes.size - 1 && bytes[start] == 0.toByte()) start++
        var trimmed = bytes.copyOfRange(start, bytes.size)
        if (trimmed.isNotEmpty() && (trimmed[0].toInt() and 0x80) != 0) {
            trimmed = byteArrayOf(0) + trimmed
        }
        return tlv(0x02, trimmed)
    }

    fun oid(vararg arcs: Long): ByteArray {
        require(arcs.size >= 2) { "OID needs at least two arcs" }
        val out = ArrayList<Byte>()
        fun arc(value: Long) {
            require(value >= 0) { "negative OID arc" }
            if (value == 0L) {
                out.add(0)
                return
            }
            val chunks = ArrayList<Int>()
            var remaining = value
            while (remaining > 0) {
                chunks.add((remaining and 0x7F).toInt())
                remaining = remaining ushr 7
            }
            chunks.reverse()
            for (index in chunks.indices) {
                val last = index == chunks.size - 1
                out.add((if (last) chunks[index] else chunks[index] or 0x80).toByte())
            }
        }
        arc(arcs[0] * 40 + arcs[1])
        for (index in 2 until arcs.size) arc(arcs[index])
        return tlv(0x06, out.toByteArray())
    }

    fun utf8(value: String): ByteArray = tlv(0x0C, value.toByteArray(Charsets.UTF_8))

    fun bitString(bytes: ByteArray): ByteArray {
        val content = ByteArray(bytes.size + 1)
        content[0] = 0
        System.arraycopy(bytes, 0, content, 1, bytes.size)
        return tlv(0x03, content)
    }

    fun utcTime(date: Date): ByteArray {
        val format = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US)
        format.timeZone = TimeZone.getTimeZone("UTC")
        return tlv(0x17, format.format(date).toByteArray(Charsets.US_ASCII))
    }
}

object LinkCrypto {
    const val TLS_PROTOCOL = "TLSv1.3"
    val SIGNATURE_OID: LongArray = longArrayOf(1, 2, 840, 10045, 4, 3, 2) // ecdsa-with-SHA256
    val COMMON_NAME_OID: LongArray = longArrayOf(2, 5, 4, 3)

    fun normalizeFingerprint(fingerprint: String): String =
        fingerprint.replace(Regex("[:\\s-]"), "").lowercase()

    fun isValidFingerprint(fingerprint: String): Boolean =
        Regex("^[0-9a-f]{64}$").matches(normalizeFingerprint(fingerprint))

    fun fingerprintOf(certificate: X509Certificate): String =
        Hashes.sha256Hex(certificate.encoded)

    /**
     * Generate an EC P-256 self-signed X.509 certificate (v1) for a device and
     * return it parsed so the caller stores canonical DER bytes.
     */
    fun generateIdentity(commonName: String): LinkIdentity {
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
        val keyPair = generator.generateKeyPair()

        val serialBytes = ByteArray(16)
        SecureRandom().nextBytes(serialBytes)
        serialBytes[0] = (serialBytes[0].toInt() and 0x7F).toByte()
        if (serialBytes.all { it == 0.toByte() }) serialBytes[15] = 1

        val now = System.currentTimeMillis()
        val notBefore = Date(now - 24L * 60 * 60 * 1000)
        val notAfter = Date(now + 3650L * 24 * 60 * 60 * 1000)

        val name = Der.sequence(
            Der.set(
                Der.sequence(
                    Der.oid(*COMMON_NAME_OID),
                    Der.utf8(commonName.take(64).ifBlank { "Clopsie device" }),
                ),
            ),
        )
        val algorithm = Der.sequence(Der.oid(*SIGNATURE_OID))
        val tbs = Der.sequence(
            Der.integer(serialBytes),
            algorithm,
            name,
            Der.sequence(Der.utcTime(notBefore), Der.utcTime(notAfter)),
            name,
            keyPair.public.encoded,
        )
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(keyPair.private)
        signer.update(tbs)
        val signature = signer.sign()
        val certificateDer = Der.sequence(tbs, algorithm, Der.bitString(signature))

        val certificate = parseCertificate(certificateDer)
        certificate.verify(keyPair.public)
        val canonical = certificate.encoded
        return LinkIdentity(
            privateKey = keyPair.private,
            certificate = certificate,
            certDer = canonical,
            fingerprint = Hashes.sha256Hex(canonical),
        )
    }

    fun parseCertificate(der: ByteArray): X509Certificate {
        val factory = CertificateFactory.getInstance("X.509")
        return factory.generateCertificate(ByteArrayInputStream(der)) as X509Certificate
    }

    fun restoreIdentity(privateKeyDer: ByteArray, privateKeyAlgorithm: String, certDer: ByteArray): LinkIdentity {
        val keyFactory = KeyFactory.getInstance(privateKeyAlgorithm)
        val privateKey = keyFactory.generatePrivate(PKCS8EncodedKeySpec(privateKeyDer))
        val certificate = parseCertificate(certDer)
        certificate.verify(certificate.publicKey)
        return LinkIdentity(
            privateKey = privateKey,
            certificate = certificate,
            certDer = certificate.encoded,
            fingerprint = fingerprintOf(certificate),
        )
    }

    fun newTlsContext(
        identity: LinkIdentity,
        expectedPeerFingerprints: Set<String> = emptySet(),
        allowUnknownPeer: Boolean = false,
    ): SSLContext {
        val normalizedPins = expectedPeerFingerprints.map { normalizeFingerprint(it) }.filter { it.isNotEmpty() }.toSet()
        val trustManager = PinnedCertTrustManager(normalizedPins, allowUnknownPeer)
        val keyManager = StaticKeyManager(identity)
        return try {
            SSLContext.getInstance(TLS_PROTOCOL).apply {
                init(arrayOf(keyManager), arrayOf(trustManager), SecureRandom())
            }
        } catch (error: Exception) {
            throw LinkTlsException("TLS 1.3 is required but not available on this runtime: ${error.message}")
        }
    }
}

/**
 * Pin-based trust manager for self-signed Clopsie peers. When allowUnknownPeer
 * is true the TLS layer accepts the certificate so pairing can exchange and pin
 * fingerprints; the application layer still refuses all data until pairing is
 * verified or the pinned fingerprint matches.
 */
class PinnedCertTrustManager(
    private val pinnedFingerprints: Set<String>,
    private val allowUnknownPeer: Boolean,
) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        verify(chain)
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        verify(chain)
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    private fun verify(chain: Array<out X509Certificate>?) {
        val leaf = chain?.firstOrNull() ?: throw CertificateException("Peer did not present a certificate")
        if (pinnedFingerprints.isEmpty()) {
            if (!allowUnknownPeer) throw CertificateException("Peer is not paired")
            return
        }
        val fingerprint = LinkCrypto.fingerprintOf(leaf)
        if (fingerprint !in pinnedFingerprints && !allowUnknownPeer) {
            throw CertificateException("Peer certificate fingerprint is not pinned")
        }
    }
}

/** Serves one device key and certificate for every TLS key-type request. */
class StaticKeyManager(private val identity: LinkIdentity) : X509ExtendedKeyManager() {
    private val alias = "clopsie-device"

    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf(alias)

    override fun chooseClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String = alias

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf(alias)

    override fun chooseServerAlias(
        keyType: String?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String = alias

    override fun getCertificateChain(alias: String?): Array<X509Certificate> = arrayOf(identity.certificate)

    override fun getPrivateKey(alias: String?): PrivateKey = identity.privateKey
}
