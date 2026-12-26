package com.t3tools.discovery

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.util.ArrayDeque

class T3PairingDiscovery {
  private val main = Handler(Looper.getMainLooper())
  private var current: Search? = null

  fun start(context: Context, found: (String, Int) -> Unit) {
    main.post {
      current?.stop()
      val nsd = context.getSystemService(NsdManager::class.java) ?: return@post
      val search = Search(nsd, found)
      current = search
      search.start()
    }
  }

  fun stop() {
    main.post { current?.stop() }
  }

  private inner class Search(
    private val nsd: NsdManager,
    private val found: (String, Int) -> Unit,
  ) : NsdManager.DiscoveryListener {
    private val seen = mutableSetOf<String>()
    private val queue = ArrayDeque<NsdServiceInfo>()
    private var resolving: NsdManager.ResolveListener? = null
    private val timeout = Runnable { stop() }

    fun start() {
      // JS timers can pause while the app is suspended.
      main.postDelayed(timeout, 6_000)
      runCatching { nsd.discoverServices("_t3code._tcp", NsdManager.PROTOCOL_DNS_SD, this) }
        .onFailure { stop() }
    }

    fun stop() {
      if (current !== this) return
      current = null
      main.removeCallbacks(timeout)
      runCatching { nsd.stopServiceDiscovery(this) }
      if (Build.VERSION.SDK_INT >= 34) {
        resolving?.let { listener -> runCatching { nsd.stopServiceResolution(listener) } }
      }
      resolving = null
      queue.clear()
    }

    override fun onServiceFound(info: NsdServiceInfo) {
      main.post {
        if (current !== this || seen.size >= 12 || !seen.add(info.serviceName)) return@post
        queue.addLast(info)
        resolveNext()
      }
    }

    // Android before API 34 allows only one outstanding resolve and cannot cancel it.
    @Suppress("DEPRECATION")
    private fun resolveNext() {
      if (current !== this || resolving != null) return
      val service = queue.pollFirst() ?: return
      val listener = object : NsdManager.ResolveListener {
        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) = finish(null)
        override fun onServiceResolved(info: NsdServiceInfo) = finish(info)

        private fun finish(info: NsdServiceInfo?) {
          main.post {
            if (current !== this@Search || resolving !== this) return@post
            resolving = null
            if (info != null && info.attributes["v"]?.decodeToString() == "1") {
              val host = info.attributes["host"]?.decodeToString()
              if (host != null) found(host, info.port)
            }
            resolveNext()
          }
        }
      }
      resolving = listener
      runCatching { nsd.resolveService(service, listener) }
        .onFailure { listener.onResolveFailed(service, NsdManager.FAILURE_INTERNAL_ERROR) }
    }

    override fun onStartDiscoveryFailed(type: String, errorCode: Int) {
      main.post { stop() }
    }
    override fun onDiscoveryStarted(type: String) {}
    override fun onStopDiscoveryFailed(type: String, errorCode: Int) {}
    override fun onDiscoveryStopped(type: String) {}
    override fun onServiceLost(info: NsdServiceInfo) {}
  }
}
