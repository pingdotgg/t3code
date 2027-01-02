package expo.modules.t3previewtunnel

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PrivateKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager
import kotlin.random.Random
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TlsPumpTest {
  private val keys: KeyPair = KeyPairGenerator.getInstance("ML-DSA-65", conscrypt).generateKeyPair()
  private val certificate = selfSigned(keys)
  private val device = DeviceIdentity(ByteArray(32) { it.toByte() }.toByteString())

  @Test
  fun roundTripsThroughPinnedTls() {
    val payload = Random(1).nextBytes(200_000)
    serve { socket ->
      val input = DataInputStream(socket.inputStream)
      val request = ByteArray(payload.size).also { input.readFully(it) }
      socket.outputStream.write(request.reversedArray())
      socket.outputStream.flush()
    }.use { server ->
      val (pump, received) = connect(server.localPort, spkiPin(certificate))
      pump.handshake.get(10, TimeUnit.SECONDS)
      pump.send(payload)
      assertArrayEquals(payload.reversedArray(), received.readExactly(payload.size))
    }
  }

  @Test
  fun refusesAWrongPinBeforeSendingAppBytes() {
    val serverSaw = CompletableFuture<Result<Int>>()
    serve { socket ->
      serverSaw.complete(runCatching { socket.inputStream.read() })
    }.use { server ->
      val (pump, _) = connect(server.localPort, "A".repeat(43))
      val failure = runCatching { pump.handshake.get(10, TimeUnit.SECONDS) }.exceptionOrNull()
      assertTrue(failure is ExecutionException)
      assertTrue(runCatching { pump.send("secret".toByteArray()) }.isFailure)
      assertFalse(serverSaw.get(10, TimeUnit.SECONDS).isSuccess)
    }
  }

  @Test
  fun reportsAWrongPinAsAKeyMismatch() {
    serve { socket -> runCatching { socket.inputStream.read() } }.use { server ->
      val trust = PinnedTrustManager("A".repeat(43))
      val (pump, _) = connect(server.localPort, trust)
      val failure = runCatching { awaitKeyCheck(pump, trust) }.exceptionOrNull()
      assertEquals("ERR_E2EE_KEY_MISMATCH", (failure as E2eeCheckFailed).code)
    }
  }

  @Test
  fun reportsAHostThatIsNotTlsAsUnreachable() {
    ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { server ->
      Thread {
        runCatching {
          server.accept().use { it.outputStream.write("HTTP/1.1 400\r\n\r\n".toByteArray()) }
        }
      }
        .apply { isDaemon = true }.start()
      val trust = PinnedTrustManager(spkiPin(certificate))
      val (pump, _) = connect(server.localPort, trust)
      val failure = runCatching { awaitKeyCheck(pump, trust) }.exceptionOrNull()
      assertEquals("ERR_E2EE_UNREACHABLE", (failure as E2eeCheckFailed).code)
    }
  }

  @Test
  fun buildsTheCertificateEveryClientBuilds() {
    val certificate = device.getCertificateChain(null).single()
    assertEquals(DEVICE_PIN, spkiPin(certificate))
    assertEquals(
      "d017e6d73585924ceb9b7adf54747f8f0c21f9a3402939d49e853c6449278323",
      certificate.tbsCertificate.toByteString().sha256().hex()
    )
    certificate.verify(certificate.publicKey, conscrypt)
  }

  @Test
  fun provesTheDeviceKeyOnlyWhenGivenOne() {
    for ((identity, expected) in listOf(device to listOf(DEVICE_PIN), null to emptyList())) {
      val clients = ClientKeys()
      serve(clients) { socket ->
        socket.outputStream.write(socket.inputStream.read())
      }.use { server ->
        val (pump, received) = connect(
          server.localPort,
          PinnedTrustManager(spkiPin(certificate)),
          identity
        )
        pump.handshake.get(10, TimeUnit.SECONDS)
        pump.send(byteArrayOf(7))
        assertArrayEquals(byteArrayOf(7), received.readExactly(1))
        assertEquals(expected, clients.pins)
      }
    }
  }

  @Test
  fun neverSendsTheDeviceCertificateToAWrongKey() {
    val serverSaw = CompletableFuture<Result<Int>>()
    val clients = ClientKeys()
    val sent = AtomicInteger()
    serve(clients) { socket ->
      serverSaw.complete(runCatching { socket.inputStream.read() })
    }.use { server ->
      val (pump, _) = connect(server.localPort, PinnedTrustManager("A".repeat(43)), device, sent)
      assertTrue(runCatching { pump.handshake.get(10, TimeUnit.SECONDS) }.isFailure)
      assertFalse(serverSaw.get(10, TimeUnit.SECONDS).isSuccess)
      assertEquals(emptyList<String>(), clients.pins)
      assertTrue(sent.get() < device.getCertificateChain(null).single().encoded.size)
    }
  }

  /** Accepts any client certificate and records whose it was. */
  private class ClientKeys : X509TrustManager {
    val pins = CopyOnWriteArrayList<String>()

    override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String?) {
      pins += spkiPin(chain.single())
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
  }

  private class Received {
    private val bytes = ByteArrayOutputStream()
    private val lock = Object()

    fun append(chunk: ByteArray) = synchronized(lock) {
      bytes.write(chunk)
      lock.notifyAll()
    }

    fun readExactly(count: Int): ByteArray = synchronized(lock) {
      val deadline = System.currentTimeMillis() + 10_000
      while (bytes.size() < count && System.currentTimeMillis() < deadline) lock.wait(100)
      assertEquals(count, bytes.size())
      bytes.toByteArray()
    }
  }

  /** Delivers the server's ciphertext in random pieces, splitting and merging TLS records. */
  private fun connect(port: Int, pin: String) = connect(port, PinnedTrustManager(pin))

  private fun connect(
    port: Int,
    trust: PinnedTrustManager,
    device: DeviceIdentity? = null,
    sent: AtomicInteger = AtomicInteger()
  ): Pair<TlsPump, Received> {
    val socket = Socket(InetAddress.getLoopbackAddress(), port)
    val pump = TlsPump(pinnedClientEngine(trust, device)) {
      sent.addAndGet(it.size)
      socket.outputStream.write(it)
    }
    val received = Received()
    Thread {
      val random = Random(2)
      val buffer = ByteArray(32 * 1024)
      runCatching {
        while (true) {
          val count = socket.inputStream.read(buffer, 0, random.nextInt(1, buffer.size))
          if (count < 0) break
          received.append(pump.receive(buffer.copyOf(count)))
        }
      }
      socket.close()
    }.apply { isDaemon = true }.start()
    pump.start()
    return pump to received
  }

  private fun serve(clients: ClientKeys? = null, handle: (Socket) -> Unit): SSLServerSocket {
    val context = SSLContext.getInstance("TLSv1.3", conscrypt)
      .apply {
        init(arrayOf(HostKey(keys.private, certificate)), clients?.let { arrayOf(it) }, null)
      }
    val server = context.serverSocketFactory
      .createServerSocket(0, 1, InetAddress.getLoopbackAddress()) as SSLServerSocket
    server.wantClientAuth = clients != null
    Thread {
      runCatching { server.accept().use(handle) }
    }.apply { isDaemon = true }.start()
    return server
  }

  /** Conscrypt's server asks for "EC" or "RSA" and uses whatever key it gets. */
  private class HostKey(
    private val key: PrivateKey,
    private val certificate: X509Certificate
  ) : X509KeyManager {
    override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: Socket?) =
      "server"

    override fun getServerAliases(type: String?, issuers: Array<out Principal>?) = arrayOf("server")

    override fun getCertificateChain(alias: String?) = arrayOf(certificate)

    override fun getPrivateKey(alias: String?) = key

    override fun chooseClientAlias(
      types: Array<out String>?,
      issuers: Array<out Principal>?,
      socket: Socket?
    ): String? = null

    override fun getClientAliases(
      type: String?,
      issuers: Array<out Principal>?
    ): Array<String>? = null
  }

  private fun selfSigned(keys: KeyPair): X509Certificate {
    val mlDsa65 = der(0x30, oid(2, 16, 840, 1, 101, 3, 4, 3, 18))
    val name = der(0x30, der(0x31, der(0x30, oid(2, 5, 4, 3), der(0x0c, "t3".toByteArray()))))
    val validity = der(
      0x30,
      der(0x17, "250101000000Z".toByteArray()),
      der(0x17, "350101000000Z".toByteArray())
    )
    val tbs = der(
      0x30,
      der(0xa0, der(0x02, byteArrayOf(2))),
      der(0x02, byteArrayOf(1)),
      mlDsa65,
      name,
      validity,
      name,
      keys.public.encoded
    )
    val signature = Signature.getInstance("ML-DSA-65", conscrypt).run {
      initSign(keys.private)
      update(tbs)
      sign()
    }
    val encoded = der(0x30, tbs, mlDsa65, der(0x03, byteArrayOf(0) + signature))
    return CertificateFactory.getInstance("X.509", conscrypt)
      .generateCertificate(encoded.inputStream()) as X509Certificate
  }

  private fun der(tag: Int, vararg parts: ByteArray): ByteArray {
    val body = parts.fold(ByteArray(0)) { all, part -> all + part }
    val length = when {
      body.size < 0x80 -> byteArrayOf(body.size.toByte())
      body.size < 0x100 -> byteArrayOf(0x81.toByte(), body.size.toByte())
      else -> byteArrayOf(0x82.toByte(), (body.size shr 8).toByte(), body.size.toByte())
    }
    return byteArrayOf(tag.toByte()) + length + body
  }

  private fun oid(first: Int, second: Int, vararg rest: Int): ByteArray {
    val body = ByteArrayOutputStream().apply { write(first * 40 + second) }
    for (arc in rest) {
      val groups = generateSequence(arc) { (it shr 7).takeIf { next -> next > 0 } }
        .map { it and 0x7f }.toList().reversed()
      groups.forEachIndexed { i, group ->
        body.write(
          if (i <
            groups.lastIndex
          ) {
            group or 0x80
          } else {
            group
          }
        )
      }
    }
    return der(0x06, body.toByteArray())
  }

  private companion object {
    /** The key of the seed 00 01 … 1f, as every client derives it. */
    const val DEVICE_PIN = "uLYhMb--hEM--yJz1_W4f3oihUos_TZvwq6thtg3xS0"
  }
}
