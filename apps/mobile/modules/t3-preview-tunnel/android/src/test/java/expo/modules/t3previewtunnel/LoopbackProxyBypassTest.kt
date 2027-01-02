package expo.modules.t3previewtunnel

import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Test

class LoopbackProxyBypassTest {
  @Test
  fun `loopback skips the system proxy, also after Android replaces the selector`() {
    val original = ProxySelector.getDefault()
    try {
      for (port in listOf(8080, 9090)) {
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy.test", port))
        ProxySelector.setDefault(object : ProxySelector() {
          override fun select(uri: URI?) = listOf(proxy)

          override fun connectFailed(uri: URI?, address: SocketAddress?, error: IOException?) = Unit
        })
        LoopbackProxyBypass.install()
        val selector = ProxySelector.getDefault()
        for (local in listOf(
          "http://127.0.0.1:41000/ws",
          "http://localhost:41000",
          "http://[::1]:41000"
        )) {
          assertEquals(listOf(Proxy.NO_PROXY), selector.select(URI(local)))
        }
        for (remote in listOf(
          "https://host.example",
          "http://127.0.0.1.example",
          "http://10.0.0.4"
        )) {
          assertEquals(listOf(proxy), selector.select(URI(remote)))
        }
      }
    } finally {
      ProxySelector.setDefault(original)
    }
  }
}
