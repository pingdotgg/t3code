package expo.modules.t3previewtunnel

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.Socket
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.Principal
import java.security.PrivateKey
import java.security.Provider
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLEngineResult
import javax.net.ssl.SSLEngineResult.HandshakeStatus
import javax.net.ssl.SSLException
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509ExtendedTrustManager
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.decodeBase64
import okio.ByteString.Companion.decodeHex
import okio.ByteString.Companion.toByteString
import org.conscrypt.Conscrypt

private const val TLS_HANDSHAKE_TIMEOUT_SECONDS = 15L
private const val KEY_CHECK_TIMEOUT_SECONDS = 10L

/** Bundled, because Android's own TLS has neither the host's key exchange nor its signatures. */
internal val conscrypt: Provider by lazy { Conscrypt.newProvider() }

/**
 * base64url, unpadded, of SHA-256 over the certificate's SubjectPublicKeyInfo DER. Parsed by
 * Conscrypt, which keeps the certificate's bytes: other parsers re-encode keys they don't know.
 */
internal fun spkiPin(certificate: X509Certificate): String =
  (
    CertificateFactory.getInstance("X.509", conscrypt)
      .generateCertificate(certificate.encoded.inputStream()) as X509Certificate
    )
    .publicKey.encoded.toByteString().sha256().base64Url().trimEnd('=')

/** Trusts exactly the server key named by [pin]; chain, hostname and expiry are ignored. */
internal class PinnedTrustManager(private val pin: String) : X509ExtendedTrustManager() {
  /** Set when a server presented a key other than [pin]; the TLS stack may not keep our exception. */
  @Volatile var rejectedKey = false
    private set

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    val leaf = chain?.firstOrNull() ?: throw CertificateException("No server certificate")
    if (spkiPin(leaf) != pin) {
      rejectedKey = true
      throw CertificateException("Server key does not match the pin")
    }
  }

  override fun checkServerTrusted(
    chain: Array<out X509Certificate>?,
    authType: String?,
    socket: Socket?
  ) = checkServerTrusted(chain, authType)

  override fun checkServerTrusted(
    chain: Array<out X509Certificate>?,
    authType: String?,
    engine: SSLEngine?
  ) = checkServerTrusted(chain, authType)

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
    throw CertificateException("Client certificates are not accepted")

  override fun checkClientTrusted(
    chain: Array<out X509Certificate>?,
    authType: String?,
    socket: Socket?
  ) = checkClientTrusted(chain, authType)

  override fun checkClientTrusted(
    chain: Array<out X509Certificate>?,
    authType: String?,
    engine: SSLEngine?
  ) = checkClientTrusted(chain, authType)

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

// DER around the key and signature; every client builds the same certificate (CN "T3 Code device").
private val PKCS8_PREFIX = "3034020100300b060960864801650304031204228020".decodeHex()
private val SPKI_PREFIX = "308207b2300b0609608648016503040312038207a100".decodeHex()
private val CERT_HEAD = "30821526".decodeHex()
private val TBS_PREFIX = (
  "30820823a003020102020101300b060960864801650304031230193117301506035504030c0e" +
    "543320436f6465206465766963653020170d3235303130313030303030305a180f3939393931" +
    "3233313233353935395a30193117301506035504030c0e543320436f646520646576696365"
  ).decodeHex()
private val SIG_PREFIX = "300b060960864801650304031203820cee00".decodeHex()

/** This device's ML-DSA-65 key, made from [seed], and the self-signed certificate that carries it. */
internal class DeviceIdentity(val seed: ByteString) : X509ExtendedKeyManager() {
  private val key: PrivateKey
  private val certificate: X509Certificate

  init {
    key = KeyFactory.getInstance("ML-DSA-65", conscrypt)
      .generatePrivate(PKCS8EncodedKeySpec(PKCS8_PREFIX.toByteArray() + seed.toByteArray()))
    // Conscrypt uses this for its own key generator but has no public call for it. Its consumer
    // rules keep the class and method under R8.
    val publicKey = Class.forName("org.conscrypt.NativeCrypto")
      .getDeclaredMethod("MLDSA65_public_key_from_seed", ByteArray::class.java)
      .apply { isAccessible = true }
      .invoke(null, seed.toByteArray()) as ByteArray
    val tbs = TBS_PREFIX.toByteArray() + SPKI_PREFIX.toByteArray() + publicKey
    val signature = Signature.getInstance("ML-DSA-65", conscrypt).run {
      initSign(key)
      update(tbs)
      sign()
    }
    val der = CERT_HEAD.toByteArray() + tbs + SIG_PREFIX.toByteArray() + signature
    certificate = CertificateFactory.getInstance("X.509", conscrypt)
      .generateCertificate(der.inputStream()) as X509Certificate
  }

  // Whatever key types Conscrypt names, this is the only key.
  override fun chooseEngineClientAlias(
    keyTypes: Array<out String>?,
    issuers: Array<out Principal>?,
    engine: SSLEngine?
  ) = ALIAS

  override fun chooseClientAlias(
    keyTypes: Array<out String>?,
    issuers: Array<out Principal>?,
    socket: Socket?
  ) = ALIAS

  override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = arrayOf(ALIAS)

  override fun getCertificateChain(alias: String?) = arrayOf(certificate)

  override fun getPrivateKey(alias: String?) = key

  override fun chooseServerAlias(
    keyType: String?,
    issuers: Array<out Principal>?,
    socket: Socket?
  ): String? = null

  override fun getServerAliases(
    keyType: String?,
    issuers: Array<out Principal>?
  ): Array<String>? = null

  private companion object {
    const val ALIAS = "device"
  }
}

/** Presents [device]'s certificate if the server asks for one, and none when it is null. */
internal fun pinnedClientEngine(trust: PinnedTrustManager, device: DeviceIdentity?): SSLEngine =
  SSLContext.getInstance("TLSv1.3", conscrypt)
    .apply { init(device?.let { arrayOf(it) }, arrayOf(trust), null) }
    .createSSLEngine()
    .apply {
      useClientMode = true
      enabledProtocols = arrayOf("TLSv1.3")
    }

internal class E2eeCheckFailed(val code: String, message: String, cause: Throwable?) :
  IOException(message, cause)

/** Waits for [pump]'s handshake, telling a key [trust] rejected apart from every other failure. */
@Suppress("TooGenericExceptionCaught") // Every failure becomes one of the two codes.
internal fun awaitKeyCheck(pump: TlsPump, trust: PinnedTrustManager) {
  try {
    pump.handshake.get(KEY_CHECK_TIMEOUT_SECONDS, TimeUnit.SECONDS)
  } catch (e: Exception) {
    val cause = (e as? ExecutionException)?.cause ?: e
    if (trust.rejectedKey) {
      throw E2eeCheckFailed("ERR_E2EE_KEY_MISMATCH", "The host's key does not match the pin", cause)
    }
    throw E2eeCheckFailed(
      "ERR_E2EE_UNREACHABLE",
      "Could not reach the host: ${cause.message}",
      cause
    )
  }
}

/**
 * Proves the host behind [tunnelUrl] holds the key named by [pin]: one WebSocket, one TLS
 * handshake, then close_notify without any application data. Does not show this device's key.
 */
internal fun checkE2eeKey(tunnelUrl: String, pin: String) {
  val url = tunnelUrl.replaceFirst(Regex("^ws"), "http").toHttpUrlOrNull()
    ?: throw IllegalArgumentException("Invalid tunnel URL")
  val trust = PinnedTrustManager(pin)
  val opened = AtomicReference<WebSocket>()
  val pump =
    TlsPump(pinnedClientEngine(trust, device = null)) { opened.get().send(it.toByteString()) }
  val webSocket = tunnelClient.newWebSocket(
    Request.Builder().url(url).build(),
    object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        opened.set(webSocket)
        runCatching { pump.start() }
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        runCatching { pump.receive(bytes.toByteArray()) }
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        pump.fail(IOException("Unexpected text frame on the tunnel"))
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        pump.fail(IOException("Tunnel closed during the TLS handshake"))
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        pump.fail(t)
      }
    }
  )
  try {
    awaitKeyCheck(pump, trust)
  } catch (e: E2eeCheckFailed) {
    webSocket.cancel()
    throw e
  }
  runCatching { pump.closeOutbound() }
  webSocket.close(1000, null)
}

/**
 * Drives a client [SSLEngine] over a message transport. Ciphertext goes out through
 * [sendCiphertext]; ciphertext that arrives is passed to [receive] in whatever pieces the transport
 * delivers. [handshake] completes only after the server passed the trust manager, and [send]
 * refuses plaintext until then.
 */
internal class TlsPump(
  private val engine: SSLEngine,
  private val sendCiphertext: (ByteArray) -> Unit
) {
  val handshake = CompletableFuture<Unit>()
  val isInboundDone: Boolean get() = engine.isInboundDone

  private var netIn = ByteBuffer.allocate(engine.session.packetBufferSize)
  private var appIn = ByteBuffer.allocate(engine.session.applicationBufferSize)
  private var netOut = ByteBuffer.allocate(engine.session.packetBufferSize)

  fun start() {
    guarded {
      engine.beginHandshake()
      drive()
    }
  }

  /** Feeds ciphertext and returns the plaintext it completed, possibly empty. */
  fun receive(ciphertext: ByteArray): ByteArray = guarded {
    if (netIn.remaining() < ciphertext.size) netIn = grow(netIn, ciphertext.size)
    netIn.put(ciphertext)
    drive()
  }

  fun send(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size) {
    guarded {
      if (!handshake.isDone || handshake.isCompletedExceptionally) {
        throw SSLException("TLS handshake has not completed")
      }
      val source = ByteBuffer.wrap(bytes, offset, length)
      while (source.hasRemaining()) {
        if (!wrap(source)) throw SSLException("TLS session closed")
      }
    }
  }

  /** Sends close_notify. */
  fun closeOutbound() {
    guarded {
      engine.closeOutbound()
      while (!engine.isOutboundDone && wrap(EMPTY)) Unit
    }
  }

  fun fail(cause: Throwable) {
    handshake.completeExceptionally(cause)
  }

  @Suppress("TooGenericExceptionCaught") // Ends the handshake for every failure, then rethrows.
  private fun <T> guarded(block: () -> T): T = synchronized(this) {
    try {
      block()
    } catch (e: Exception) {
      fail(e)
      throw e
    }
  }

  private fun drive(): ByteArray {
    val plain = ByteArrayOutputStream()
    while (true) {
      val progressed = when (engine.handshakeStatus) {
        HandshakeStatus.NEED_TASK -> {
          generateSequence { engine.delegatedTask }.forEach { it.run() }
          true
        }
        HandshakeStatus.NEED_WRAP -> wrap(EMPTY)
        else -> unwrap(plain)
      }
      if (!progressed) break
    }
    val established = engine.handshakeStatus == HandshakeStatus.NOT_HANDSHAKING &&
      !engine.isInboundDone && !engine.isOutboundDone
    if (established) handshake.complete(Unit)
    return plain.toByteArray()
  }

  private fun unwrap(plain: ByteArrayOutputStream): Boolean {
    netIn.flip()
    val result = try {
      engine.unwrap(netIn, appIn)
    } finally {
      netIn.compact()
    }
    appIn.flip()
    plain.write(appIn.array(), appIn.arrayOffset() + appIn.position(), appIn.remaining())
    appIn.clear()
    return when (result.status) {
      SSLEngineResult.Status.BUFFER_OVERFLOW -> {
        appIn = grow(appIn, engine.session.applicationBufferSize)
        true
      }
      SSLEngineResult.Status.BUFFER_UNDERFLOW -> {
        if (netIn.capacity() < engine.session.packetBufferSize) {
          netIn = grow(netIn, engine.session.packetBufferSize)
        }
        false
      }
      SSLEngineResult.Status.CLOSED -> false
      else -> result.bytesConsumed() > 0 || result.bytesProduced() > 0 ||
        engine.handshakeStatus == HandshakeStatus.NEED_WRAP ||
        engine.handshakeStatus == HandshakeStatus.NEED_TASK
    }
  }

  private fun wrap(source: ByteBuffer): Boolean {
    netOut.clear()
    val result = engine.wrap(source, netOut)
    if (result.status == SSLEngineResult.Status.BUFFER_OVERFLOW) {
      netOut = ByteBuffer.allocate(netOut.capacity() + engine.session.packetBufferSize)
      return true
    }
    netOut.flip()
    if (netOut.hasRemaining()) sendCiphertext(ByteArray(netOut.remaining()).also { netOut.get(it) })
    return result.bytesProduced() > 0 ||
      (result.status == SSLEngineResult.Status.OK && result.bytesConsumed() > 0)
  }

  private companion object {
    val EMPTY: ByteBuffer = ByteBuffer.allocate(0)

    /** Copies a buffer in write mode into a larger one, also in write mode. */
    fun grow(buffer: ByteBuffer, extra: Int): ByteBuffer {
      buffer.flip()
      return ByteBuffer.allocate(buffer.remaining() + extra).put(buffer)
    }
  }
}

/**
 * A plain listener on 127.0.0.1 whose connections each become one WebSocket to [tunnelUrl],
 * carrying TLS that only the server holding the key named by [pin] can terminate. The relay in
 * between sees ciphertext only, and the bytes inside pass through unchanged. New connections prove
 * [device]'s key to the server.
 */
internal class E2eeForwarder(
  private val tunnelUrl: String,
  private val pin: String,
  @Volatile var device: DeviceIdentity,
  port: Int = 0
) {
  private val server = LoopbackServer(port, "t3-e2ee-forwarder", ::serve)
  val port: Int = server.port
  val isClosed: Boolean get() = server.isClosed

  fun close() = server.close()

  private fun serve(socket: Socket) {
    val url = tunnelUrl.replaceFirst(Regex("^ws"), "http").toHttpUrlOrNull() ?: return
    val input = socket.getInputStream()
    val output = socket.getOutputStream()
    val opened = AtomicReference<WebSocket>()
    val pump =
      TlsPump(pinnedClientEngine(PinnedTrustManager(pin), device)) {
        opened.get().send(it.toByteString())
      }
    val closed = CompletableFuture<Unit>()

    fun end(webSocket: WebSocket, cause: Throwable?) {
      if (cause != null) webSocket.cancel()
      pump.fail(cause ?: IOException("Tunnel closed"))
      closed.complete(Unit)
    }
    val webSocket = tunnelClient.newWebSocket(
      Request.Builder().url(url).build(),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          opened.set(webSocket)
          runCatching { pump.start() }.onFailure { end(webSocket, it) }
        }

        // Writing here blocks OkHttp's reader thread, so a client that stops reading stops the
        // tunnel from reading too instead of buffering the response in memory.
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          runCatching {
            val plain = pump.receive(bytes.toByteArray())
            if (plain.isNotEmpty()) output.write(plain)
            if (pump.isInboundDone) {
              webSocket.close(1000, null)
              end(webSocket, null)
            }
          }.onFailure { end(webSocket, it) }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          end(webSocket, IOException("Unexpected text frame on the tunnel"))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(1000, null)
          end(webSocket, null)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          end(webSocket, t)
        }
      }
    )
    // A pin mismatch fails here, before a byte of the client's is read or sent.
    val established = runCatching {
      pump.handshake.get(TLS_HANDSHAKE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }.isSuccess
    if (!established) {
      webSocket.cancel()
      return
    }
    val reader = Thread({ sendClientBytes(input, pump, webSocket, closed) }, "t3-e2ee-forwarder-up")
      .apply { isDaemon = true }
    reader.start()
    closed.get()
    // Let the client read what has already arrived before the connection ends.
    runCatching {
      output.flush()
      socket.shutdownOutput()
    }
    reader.join(1000)
  }

  private fun sendClientBytes(
    input: java.io.InputStream,
    pump: TlsPump,
    webSocket: WebSocket,
    closed: CompletableFuture<Unit>
  ) {
    val buffer = ByteArray(16 * 1024)
    try {
      var count = input.read(buffer)
      while (count >= 0) {
        pump.send(buffer, 0, count)
        // OkHttp queues sends without limit and fails the socket past 16 MiB.
        while (webSocket.queueSize() > SEND_HIGH_WATER_BYTES && !closed.isDone) Thread.sleep(5)
        count = input.read(buffer)
      }
      pump.closeOutbound()
      webSocket.close(1000, null)
    } catch (_: Exception) {
      webSocket.cancel()
    }
  }
}

/** Running forwarders, one per (tunnel URL, pin). */
internal object E2eeForwarders {
  private val running = HashMap<Pair<String, String>, E2eeForwarder>()

  /**
   * Checks the host key, then reports the listener's port to [done]. The check runs on its own
   * thread so the caller's queue is not held for its timeout.
   */
  fun open(tunnelUrl: String, pin: String, deviceSeed: String, done: (Result<Int>) -> Unit) {
    require(tunnelUrl.replaceFirst(Regex("^ws"), "http").toHttpUrlOrNull() != null) {
      "Invalid tunnel URL"
    }
    require(pin.isNotBlank()) { "Missing certificate pin" }
    val seed = deviceSeed.decodeBase64()
    require(seed?.size == 32) { "The device seed must be 32 bytes" }
    LoopbackProxyBypass.install()
    val check = Thread({
      done(
        runCatching {
          checkE2eeKey(tunnelUrl, pin)
          listen(tunnelUrl, pin, seed!!)
        }
      )
    }, "t3-e2ee-key-check")
    check.isDaemon = true
    check.start()
  }

  @Synchronized
  private fun listen(tunnelUrl: String, pin: String, seed: ByteString): Int {
    val key = tunnelUrl to pin
    val previous = running[key]
    val device =
      running.values.firstOrNull { it.device.seed == seed }?.device ?: DeviceIdentity(seed)
    if (previous != null && !previous.isClosed) {
      previous.device = device
      return previous.port
    }
    val forwarder = previous
      ?.let { runCatching { E2eeForwarder(tunnelUrl, pin, device, it.port) }.getOrNull() }
      ?: E2eeForwarder(tunnelUrl, pin, device)
    running[key] = forwarder
    return forwarder.port
  }

  /** The port the pair's forwarder is listening on, or null. */
  @Synchronized
  fun port(tunnelUrl: String, pin: String): Int? {
    // Asked before each request, so a proxy change since the last one can't expose it.
    LoopbackProxyBypass.install()
    return running[tunnelUrl to pin]?.takeIf { !it.isClosed }?.port
  }

  @Synchronized
  fun close(port: Int) {
    running.values.filter { it.port == port }.forEach { it.close() }
    running.values.removeAll { it.port == port }
  }
}
