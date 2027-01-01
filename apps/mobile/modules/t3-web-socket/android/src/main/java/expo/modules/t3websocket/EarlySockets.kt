package expo.modules.t3websocket

import android.app.ActivityManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject

internal typealias SocketEvents = (name: String, body: Map<String, Any?>) -> Unit

/** A socket opened before JavaScript ran. It holds its events until JavaScript adopts it. */
internal class EarlySocket(
  val id: Int,
  val url: String,
  val authorization: String
) : WebSocketListener() {
  private val lock = Any()
  private val held = ArrayDeque<Pair<String, Map<String, Any?>>>()
  private var events: SocketEvents? = null
  private var open = false
  private var abandoned = false
  lateinit var socket: WebSocket

  /** Ended sockets are not adopted, so JavaScript dials as it would have. */
  @Volatile
  var ended = false
    private set

  /** Sends what happened so far, then every later event, in order. */
  fun deliverTo(events: SocketEvents) = synchronized(lock) {
    if (abandoned) return
    while (held.isNotEmpty()) held.removeFirst().let { (name, body) -> events(name, body) }
    this.events = events
  }

  /** Cancels without another event, also if [deliverTo] is still to come. */
  fun abandon() {
    synchronized(lock) {
      abandoned = true
      events = null
      held.clear()
    }
    socket.cancel()
  }

  fun close(code: Int, reason: String) {
    // OkHttp would finish a handshake it is asked to close.
    if (!synchronized(lock) { open } || !socket.close(code, reason)) socket.cancel()
  }

  private fun emit(name: String, vararg body: Pair<String, Any?>) {
    if (abandoned) return
    val event = mapOf("id" to id, *body)
    val events = events
    if (events == null) held.addLast(name to event) else events(name, event)
  }

  private fun end(code: Int, reason: String, clean: Boolean, failure: String? = null) {
    synchronized(lock) {
      if (ended) return
      ended = true
      if (failure != null) emit("error", "message" to failure)
      emit("close", "code" to code, "reason" to reason, "wasClean" to clean)
    }
  }

  override fun onOpen(webSocket: WebSocket, response: Response) = synchronized(lock) {
    open = true
    emit("open")
  }

  override fun onMessage(webSocket: WebSocket, text: String) = synchronized(lock) {
    emit("message", "text" to text)
  }

  override fun onMessage(webSocket: WebSocket, bytes: ByteString) =
    synchronized(lock) { emit("message", "data" to bytes.toByteArray()) }

  override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
    webSocket.close(1000, null)
    end(code, reason, clean = true)
  }

  override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = end(
    code,
    reason,
    clean = true
  )

  override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
    end(1006, "", clean = false, failure = t.message ?: t.toString())
}

/** Opens last launch's sockets while JavaScript still loads. */
internal class EarlySockets(
  private val executor: ScheduledExecutorService,
  private val client: () -> OkHttpClient = ::OkHttpClient,
  private val network: () -> Network? = { null },
  private val now: () -> Long = SystemClock::elapsedRealtime,
  private val adoptWithinMs: Long = 8_000
) {
  private class Waiting(val socket: EarlySocket, val network: Network?, val since: Long)

  private val ids = AtomicInteger(1)
  private val waiting = mutableListOf<Waiting>()

  /** Guarded by [waiting], so that nothing opens after [stop]. */
  private var wanted = true

  /** A target that fails leaves the others, and its own connect to JavaScript. */
  fun open(targets: List<EarlySocketTarget>, proof: (EarlySocketTarget) -> String) {
    if (targets.isEmpty()) return
    val client = client()
    for (target in targets) runCatching { open(client, target, proof(target)) }
  }

  private fun open(client: OkHttpClient, target: EarlySocketTarget, proof: String) {
    val socket = EarlySocket(ids.getAndIncrement(), target.url, "DPoP ${target.accessToken}")
    val request = Request.Builder()
      .url(target.url)
      .header("authorization", socket.authorization)
      .header("dpop", proof)
      .build()
    val entry = Waiting(socket, network(), now())
    synchronized(waiting) {
      if (!wanted) return
      socket.socket = client.newWebSocket(request, socket)
      waiting += entry
    }
    executor.schedule(
      { if (synchronized(waiting) { waiting.remove(entry) }) socket.close(1000, "") },
      adoptWithinMs,
      TimeUnit.MILLISECONDS
    )
  }

  /** The socket that [url] and [authorization] would open again, if it is still good. */
  fun adopt(url: String, authorization: String): EarlySocket? {
    val match = synchronized(waiting) {
      waiting.find {
        it.socket.url == url && it.socket.authorization == authorization
      }?.also(waiting::remove)
    }
    // The phone can sleep through the timer, or move to a network where the socket is dead.
    val good = match != null && !match.socket.ended &&
      now() - match.since <= adoptWithinMs && match.network == network()
    if (!good) match?.socket?.close(1000, "")
    return match?.socket?.takeIf { good }
  }

  /** On another thread, because JavaScript learns the socket's id only when its call returns. */
  fun deliver(
    socket: EarlySocket,
    events: SocketEvents
  ) = executor.execute { socket.deliverTo(events) }

  /** Also for a launch that is still reading its credentials. */
  fun stop() {
    val unused = synchronized(waiting) {
      wanted = false
      waiting.toList().also { waiting.clear() }
    }
    for (entry in unused) entry.socket.close(1000, "")
  }

  companion object {
    private const val PREFERENCES = "t3.early-sockets"
    private const val CATALOG_KEY = "t3code.connection-catalog.v1"
    private const val ACCOUNT_KEY = "t3code.cloud.relay-account"
    private const val PROOF_KEY = "t3code.cloud.dpop-proof-key"

    @Volatile
    var launched: EarlySockets? = null
      private set

    /** A push or a background job starts the process too, and needs no socket. */
    private fun isForeground(): Boolean {
      val process = ActivityManager.RunningAppProcessInfo().also(ActivityManager::getMyMemoryState)
      return process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    fun start(context: Context) {
      val urls =
        preferences(context).all.values.filterIsInstance<String>()
      if (urls.isEmpty() || !isForeground()) return
      val connectivity = context.getSystemService(ConnectivityManager::class.java)
      val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "t3-early-sockets") }
      val sockets = EarlySockets(executor, network = { connectivity?.activeNetwork })
      launched = sockets
      executor.execute {
        // An unreadable store or key leaves the connect to JavaScript, which reports it.
        runCatching {
          val catalog = readSecureStore(context, CATALOG_KEY) ?: return@execute
          val accountId = readSecureStore(context, ACCOUNT_KEY)
          val targets = EarlySocketPlan.targets(
            urls,
            JSONObject(catalog),
            accountId,
            System.currentTimeMillis()
          )
          if (targets.isEmpty()) return@execute
          val key = JSONObject(readSecureStore(context, PROOF_KEY) ?: return@execute)
          // The reads take a while, and the user can have left.
          if (!isForeground()) return@execute
          sockets.open(targets) {
            EarlySocketPlan.proof(key, it, System.currentTimeMillis(), UUID.randomUUID().toString())
          }
        }
      }
    }

    private fun preferences(context: Context) =
      context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    /** Keeps the latest URL for each host. */
    fun remember(context: Context, url: String) {
      val origin = EarlySocketPlan.tlsOrigin(url) ?: return
      preferences(context).edit().putString(origin, url).apply()
    }

    /** For an account that leaves. On disk before this returns, as the app can end right after. */
    fun clear(context: Context) {
      preferences(context).edit().clear().commit()
      launched?.stop()
    }
  }
}
