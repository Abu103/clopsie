package org.clopsie.app.ai

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

enum class KeyStorageMode(val label: String) {
    KEYSTORE("Android Keystore · AES-GCM"),
    MEMORY("Memory only · Keystore unavailable"),
}

/** Pure AES-GCM envelope helper, testable on the JVM. */
object AesGcm {
    const val IV_BYTES = 12
    const val TAG_BITS = 128

    fun encrypt(key: SecretKey, plaintext: ByteArray, random: SecureRandom = SecureRandom()): String {
        val iv = ByteArray(IV_BYTES)
        random.nextBytes(iv)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        val ciphertext = cipher.doFinal(plaintext)
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return Base64.getEncoder().encodeToString(combined)
    }

    fun decrypt(key: SecretKey, encoded: String): ByteArray {
        val combined = Base64.getDecoder().decode(encoded)
        if (combined.size <= IV_BYTES) throw IllegalArgumentException("Encrypted value is too short.")
        val iv = combined.copyOfRange(0, IV_BYTES)
        val ciphertext = combined.copyOfRange(IV_BYTES, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        return cipher.doFinal(ciphertext)
    }
}

/**
 * Stores provider API keys encrypted with Android Keystore AES-GCM.
 *
 * If Keystore is unavailable (or fails), keys stay in memory for this process
 * only. Plaintext keys are never written to disk.
 */
class ApiKeyStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val memoryKeys = ConcurrentHashMap<String, String>()
    private var cachedKey: SecretKey? = null
    private var keystoreChecked = false
    private var keystoreFailed = false

    @Synchronized
    fun storageMode(): KeyStorageMode {
        return if (getKeystoreKey() != null) KeyStorageMode.KEYSTORE else KeyStorageMode.MEMORY
    }

    @Synchronized
    fun save(keyId: String, apiKey: String): KeyStorageMode {
        if (apiKey.isBlank()) {
            clear(keyId)
            return storageMode()
        }
        val key = getKeystoreKey()
        if (key != null) {
            try {
                val encrypted = encryptWithKeystore(key, apiKey)
                prefs.edit().putString(PREFIX + keyId, encrypted).apply()
                memoryKeys.remove(keyId)
                return KeyStorageMode.KEYSTORE
            } catch (_: Throwable) {
                keystoreFailed = true
                cachedKey = null
            }
        }
        memoryKeys[keyId] = apiKey
        prefs.edit().remove(PREFIX + keyId).apply()
        return KeyStorageMode.MEMORY
    }

    @Synchronized
    fun load(keyId: String): String? {
        memoryKeys[keyId]?.let { return it }
        val encrypted = prefs.getString(PREFIX + keyId, null) ?: return null
        val key = getKeystoreKey() ?: return null
        return try {
            decryptWithKeystore(key, encrypted)
        } catch (_: Throwable) {
            null
        }
    }

    @Synchronized
    fun hasKey(keyId: String): Boolean = load(keyId) != null

    @Synchronized
    fun clear(keyId: String) {
        memoryKeys.remove(keyId)
        prefs.edit().remove(PREFIX + keyId).apply()
    }

    @Synchronized
    private fun getKeystoreKey(): SecretKey? {
        if (keystoreFailed) return null
        cachedKey?.let { return it }
        if (keystoreChecked) return cachedKey
        keystoreChecked = true
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = keyStore.getKey(ALIAS, null) as? SecretKey
            val key = existing ?: generateKeystoreKey()
            cachedKey = key
            key
        } catch (_: Throwable) {
            keystoreFailed = true
            null
        }
    }

    private fun generateKeystoreKey(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encryptWithKeystore(key: SecretKey, plaintext: String): String {
        // Let Android Keystore generate the IV; its randomized-encryption policy
        // rejects caller-provided IVs for Keystore-backed GCM keys.
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return Base64.getEncoder().encodeToString(combined)
    }

    private fun decryptWithKeystore(key: SecretKey, encoded: String): String {
        val combined = Base64.getDecoder().decode(encoded)
        if (combined.size <= 12) throw IllegalArgumentException("Encrypted value is too short.")
        val iv = combined.copyOfRange(0, 12)
        val ciphertext = combined.copyOfRange(12, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(AesGcm.TAG_BITS, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    companion object {
        private const val PREFS_NAME = "clopsie_ai_keys"
        private const val PREFIX = "enc:"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "clopsie.ai.keys.v1"
    }
}
