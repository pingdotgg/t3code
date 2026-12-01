package com.margelo.nitro.app.t3platform

import android.os.Trace
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec

class HybridT3Platform : HybridT3PlatformSpec() {
  private val random = SecureRandom()

  override fun markStartupPhase(phase: String) {
    Trace.beginSection(phase)
    Trace.endSection()
  }

  override fun markLiveThreadShellSubmitted() {
    Trace.beginSection("Live thread shell submitted")
    Trace.endSection()
  }

  override fun takePrefetchedGetSync(url: String): PrefetchedHttpResponse? = null

  override fun takePrefetchedGet(url: String): Promise<PrefetchedHttpResponse?> =
    Promise.resolved(null)

  override fun randomBytes(length: Double): ArrayBuffer {
    val bytes = ByteArray(length.toInt())
    random.nextBytes(bytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun digest(algorithm: String, data: ArrayBuffer): ArrayBuffer {
    if (algorithm !in DIGESTS) throw IllegalArgumentException("Unsupported digest algorithm $algorithm")
    val output = MessageDigest.getInstance(algorithm).digest(data.toByteArray())
    return ArrayBuffer.copy(ByteBuffer.wrap(output))
  }

  // Android cannot be built for the trial yet (no JDK host with hermesc); Keystore storage comes with it.
  override fun getSecureItem(key: String): String? = unsupported()

  override fun setSecureItem(key: String, value: String) = unsupported()

  override fun removeSecureItem(key: String) = unsupported()

  override fun generateDpopKey(): ArrayBuffer {
    val generator = KeyPairGenerator.getInstance("EC")
    generator.initialize(ECGenParameterSpec("secp256r1"), random)
    val pair = generator.generateKeyPair()
    val private = pair.private as ECPrivateKey
    val public = pair.public as ECPublicKey
    val output = fixed(private.s) + byteArrayOf(0x04) + fixed(public.w.affineX) + fixed(public.w.affineY)
    return ArrayBuffer.copy(ByteBuffer.wrap(output))
  }

  // java.security cannot derive a public point, so a throwaway signature proves the pair.
  override fun dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer): Boolean {
    val point = publicKey.toByteArray()
    if (point.size != 65 || point[0] != 0x04.toByte()) return false
    val public = KeyFactory.getInstance("EC").generatePublic(
      ECPublicKeySpec(
        ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65))),
        P256,
      ),
    )
    val challenge = ByteArray(32).also(random::nextBytes)
    val signer = Signature.getInstance("SHA256withECDSA")
    signer.initSign(privateKey(privateKey))
    signer.update(challenge)
    val signature = signer.sign()
    val verifier = Signature.getInstance("SHA256withECDSA")
    verifier.initVerify(public)
    verifier.update(challenge)
    return verifier.verify(signature)
  }

  override fun signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer): ArrayBuffer {
    val signer = Signature.getInstance("SHA256withECDSA")
    signer.initSign(privateKey(privateKey))
    signer.update(signingInput.toByteArray())
    return ArrayBuffer.copy(ByteBuffer.wrap(derToRaw(signer.sign())))
  }

  // The cache is iOS-only for now; Android reads nothing, so every open loads from the server.
  override fun readCacheFile(path: String): Promise<String?> = Promise.resolved(null)

  override fun writeCacheFile(path: String, contents: String): Promise<Unit> = Promise.resolved(Unit)

  override fun removeCacheFiles(path: String): Promise<Unit> = Promise.resolved(Unit)

  override fun readCacheFileBytes(path: String): Promise<ArrayBuffer> =
    Promise.rejected(UnsupportedOperationException("Cache files are not implemented on Android yet"))

  override fun uploadCacheFile(
    id: String,
    url: String,
    path: String,
    contentType: String,
    onProgress: Callback<(fraction: Double) -> Unit>,
  ): Promise<Double> = Promise.resolved(0.0)

  override fun cancelUpload(id: String) = Unit

  override fun getAppState(): String = "active"

  override fun getLastBackgroundDurationMs(): Double? = null

  override fun setAppStateListener(listener: Callback<(state: String) -> Unit>?) = Unit

  override fun getNetworkPath(): NetworkPath = NetworkPath("unknown", "none")

  override fun setNetworkPathListener(listener: Callback<(path: NetworkPath) -> Unit>?) = Unit

  override fun openURL(url: String): Promise<Boolean> = Promise.resolved(false)

  override fun openAppSettings() = Unit

  override fun copyText(text: String) = Unit

  override fun pastedText(): Promise<String?> = Promise.resolved(null)

  // Deep links and FCM pushes come with the Android build of the trial.
  override fun getAppBuild(): AppBuild = AppBuild("", "", "", "Android device", "")

  override fun setOpenURLListener(listener: Callback<(url: String) -> Unit>?) = Unit

  override fun getNotificationPermission(): Promise<String> = Promise.resolved("denied")

  override fun requestNotificationPermission(): Promise<String> = Promise.resolved("denied")

  override fun registerForPushNotifications(): Promise<String> =
    Promise.rejected(UnsupportedOperationException("Push notifications are not implemented on Android yet"))

  override fun setNotificationResponseListener(listener: Callback<(body: String) -> Unit>?) = Unit

  override fun setForegroundSuppressedDeepLink(deepLink: String?) = Unit

  private fun privateKey(scalar: ArrayBuffer) =
    KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, scalar.toByteArray()), P256))

  private fun unsupported(): Nothing =
    throw UnsupportedOperationException("Secure storage is not implemented on Android yet")

  companion object : HybridT3PlatformSpec.Companion {
    private val DIGESTS = setOf("MD5", "SHA-1", "SHA-256", "SHA-384", "SHA-512")

    private val P256: ECParameterSpec =
      AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
      }

    private fun fixed(value: BigInteger): ByteArray {
      val bytes = value.toByteArray()
      return when {
        bytes.size == 32 -> bytes
        bytes.size > 32 -> bytes.copyOfRange(bytes.size - 32, bytes.size)
        else -> ByteArray(32 - bytes.size) + bytes
      }
    }

    /** ASN.1 `SEQUENCE { INTEGER r, INTEGER s }` to the JOSE `r‖s` form. */
    private fun derToRaw(der: ByteArray): ByteArray {
      var offset = 2 + if (der[1].toInt() and 0x80 != 0) der[1].toInt() and 0x7f else 0
      val integers = List(2) {
        val length = der[offset + 1].toInt() and 0xff
        val value = BigInteger(1, der.copyOfRange(offset + 2, offset + 2 + length))
        offset += 2 + length
        fixed(value)
      }
      return integers[0] + integers[1]
    }

    override fun constructor() = HybridT3Platform()
  }
}
