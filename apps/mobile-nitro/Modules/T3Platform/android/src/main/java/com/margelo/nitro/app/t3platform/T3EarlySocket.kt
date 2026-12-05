package com.margelo.nitro.app.t3platform

import android.content.Context
import android.os.SystemClock
import android.util.Base64
import java.io.File
import java.math.BigInteger
import java.net.URI
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject

/** A socket address, compared the way the catalog's routes are. */
internal data class SocketTarget(
  val scheme: String,
  val host: String,
  val port: Int,
  val path: String,
  val query: String?,
) {
  /** Same scheme, host, port and path. The query only carries per-connection client parameters. */
  fun hasSameAddress(other: SocketTarget) =
    scheme == other.scheme && host == other.host && port == other.port && path == other.path

  /**
   * The parameters that change what the server sends. The owner ids only label the client, and
   * the account one is missing until the cloud session has loaded.
   */
  fun negotiatedQuery(): Map<String, String> =
    (query ?: "").split('&').filter { it.isNotEmpty() }.associate {
      val name = it.substringBefore('=')
      name to it.substringAfter('=', "")
    }.filterKeys { it != "clientOwner" && it != "clientDevice" }

  companion object {
    fun parse(url: String): SocketTarget? = runCatching {
      val uri = URI(url)
      val scheme = uri.scheme?.lowercase() ?: return null
      if (scheme != "ws" && scheme != "wss") return null
      val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
      SocketTarget(
        scheme = scheme,
        host = host,
        port = if (uri.port != -1) uri.port else if (scheme == "wss") 443 else 80,
        path = uri.rawPath?.takeIf { it.isNotEmpty() } ?: "/",
        query = uri.rawQuery,
      )
    }.getOrNull()
  }
}

/** What JavaScript saved for a socket. Secrets stay in the catalog that `credential` names. */
internal data class LaunchHint(
  val url: String,
  val environmentId: String,
  val scheme: String,
  val credentialStore: String,
  val credentialKey: String,
  val bootstrapFrames: List<String>,
) {
  /**
   * Whether a key-bound token may go to this address before the descriptor is read: TLS proves
   * who answers, and loopback cannot move.
   */
  fun opensBeforeDescriptor(): Boolean {
    if (scheme != "DPoP") return false
    val target = SocketTarget.parse(url) ?: return false
    return target.scheme == "wss" || isLoopback(target.host)
  }

  companion object {
    private const val MAX_BOOTSTRAP_FRAMES = 8
    private const val MAX_BOOTSTRAP_FRAME_BYTES = 64 * 1024

    /** Reads `cacheDir/t3code/launch-state.json`, which JavaScript writes. */
    fun read(context: Context): List<LaunchHint> = runCatching {
      val file = File(File(context.cacheDir, "t3code"), "launch-state.json")
      if (!file.isFile) return emptyList()
      val root = JSONObject(file.readText(Charsets.UTF_8))
      if (root.optInt("version") != 1) return emptyList()
      val environments = root.optJSONObject("environments") ?: return emptyList()
      environments.keys().asSequence().mapNotNull { environmentId ->
        val hint = environments.optJSONObject(environmentId)?.optJSONObject("hint")
        val credential = hint?.optJSONObject("credential")
        if (hint == null || credential == null || hint.optString("environmentId") != environmentId) {
          return@mapNotNull null
        }
        LaunchHint(
          url = hint.optString("url"),
          environmentId = environmentId,
          scheme = hint.optString("scheme"),
          credentialStore = credential.optString("store"),
          credentialKey = credential.optString("key"),
          bootstrapFrames = validFrames(hint.optJSONArray("bootstrapFrames")),
        )
      }.toList()
    }.getOrDefault(emptyList())

    /** The saved requests that are well-formed RPC requests, within the size the socket may send. */
    private fun validFrames(frames: JSONArray?): List<String> {
      val valid = ArrayList<String>()
      for (index in 0 until (frames?.length() ?: 0)) {
        if (valid.size >= MAX_BOOTSTRAP_FRAMES) break
        val frame = frames?.optString(index) ?: continue
        if (frame.toByteArray(Charsets.UTF_8).size > MAX_BOOTSTRAP_FRAME_BYTES) continue
        val request = runCatching { JSONObject(frame) }.getOrNull() ?: continue
        if (request.optString("_tag") != "Request") continue
        if ((request.opt("id") as? String).isNullOrEmpty()) continue
        if ((request.opt("tag") as? String).isNullOrEmpty()) continue
        valid.add(frame)
      }
      return valid
    }

    private fun isLoopback(rawHost: String): Boolean {
      val host = rawHost.removePrefix("[").removeSuffix("]").trimEnd('.')
      if (host == "localhost" || host == "::1") return true
      val octets = host.split('.').map { part ->
        if (part.isEmpty() || !part.all { it in '0'..'9' }) null else part.toIntOrNull()
      }
      return octets.size == 4 && octets.all { it != null && it in 0..255 } && octets[0] == 127
    }
  }
}

/**
 * Whether a launch hint still names a route JavaScript would dial with the same credential. The
 * hint outlives the session that wrote it, so a route removed or moved to another host since
 * then must not receive the token. Mirrors `T3EarlySocketRoute.swift`.
 */
internal object EarlySocketRoute {
  fun isSavedRoute(hint: LaunchHint, catalog: JSONObject): Boolean {
    val dialed = SocketTarget.parse(hint.url) ?: return false
    return savedSocketTargets(hint, catalog).any { it.hasSameAddress(dialed) }
  }

  private fun objects(array: JSONArray?): List<JSONObject> =
    (0 until (array?.length() ?: 0)).mapNotNull { array?.optJSONObject(it) }

  private fun savedSocketTargets(hint: LaunchHint, catalog: JSONObject): List<SocketTarget> {
    val environmentId = hint.environmentId
    val disabled = catalog.optJSONArray("disabledEnvironmentIds")
    for (index in 0 until (disabled?.length() ?: 0)) {
      if (disabled?.optString(index) == environmentId) return emptyList()
    }
    val targets = objects(catalog.optJSONArray("targets"))
    val routeProfiles = objects(catalog.optJSONArray("profiles")).filter { profile ->
      profile.optString("environmentId") == environmentId &&
        targets.any {
          it.optString("environmentId") == environmentId &&
            it.has("connectionId") &&
            it.optString("connectionId") == profile.optString("connectionId")
        }
    }
    val wsBaseUrls: List<String> = when (hint.credentialStore) {
      // A paired route and the routes learned from it share one stored credential.
      "credentials" -> routeProfiles
        .filter {
          it.optString("authorization") != "t3-connect" &&
            credentialConnectionId(it.optString("connectionId")) == hint.credentialKey
        }
        .mapNotNull { it.optString("wsBaseUrl").takeIf(String::isNotEmpty) }
      "remoteDpopTokens" -> {
        if (hint.credentialKey != environmentId) return emptyList()
        // The relay route dials the endpoint saved with its token; learned T3 Connect routes
        // dial their own address with that same token.
        val hasRelayRoute = targets.any {
          it.optString("environmentId") == environmentId &&
            it.optString("_tag") == "RelayConnectionTarget"
        }
        val relayEndpoint = if (!hasRelayRoute) null else
          objects(catalog.optJSONArray("remoteDpopTokens"))
            .firstOrNull { it.optString("environmentId") == environmentId }
            ?.optJSONObject("endpoint")?.optString("wsBaseUrl")?.takeIf(String::isNotEmpty)
        listOfNotNull(relayEndpoint) + routeProfiles
          .filter { it.optString("authorization") == "t3-connect" }
          .mapNotNull { it.optString("wsBaseUrl").takeIf(String::isNotEmpty) }
      }
      else -> emptyList()
    }
    return wsBaseUrls.mapNotNull(::rpcSocketTarget)
  }

  /** Mirrors `credentialConnectionId` in client-runtime's `connection/routes.ts`. */
  private fun credentialConnectionId(connectionId: String): String {
    val at = connectionId.indexOf('@')
    return if (connectionId.startsWith("learned:") && at != -1) connectionId.substring(at + 1)
    else connectionId
  }

  /** Mirrors `rpcSocketUrl` in client-runtime's `authorization/remote.ts`: a bare base dials `/ws`. */
  private fun rpcSocketTarget(wsBaseUrl: String): SocketTarget? {
    val target = SocketTarget.parse(wsBaseUrl) ?: return null
    return if (target.path == "/") target.copy(path = "/ws") else target
  }
}

/** The upgrade headers for a hint, from the credential the stored catalog holds for it. */
internal object EarlyCredential {
  private const val DPOP_KEY = "t3code.cloud.dpop-proof-key"
  private const val RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account"
  private const val URL_SAFE = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

  fun headers(hint: LaunchHint, catalog: JSONObject, readSecure: (String) -> String?): Map<String, String>? {
    fun objects(name: String): List<JSONObject> {
      val array = catalog.optJSONArray(name)
      return (0 until (array?.length() ?: 0)).mapNotNull { array?.optJSONObject(it) }
    }
    fun dpop(token: String, expiresAt: Double?, jwk: JSONObject): Map<String, String>? {
      // JavaScript renews a token this close to expiry before it connects.
      if (token.isEmpty() || (expiresAt != null && expiresAt < System.currentTimeMillis() + 60_000)) return null
      val proof = dpopProof(hint.url, token, jwk) ?: return null
      return mapOf("authorization" to "DPoP $token", "dpop" to proof)
    }
    fun signingKey(): JSONObject? = runCatching { JSONObject(readSecure(DPOP_KEY) ?: return null) }
      .getOrNull()
      ?.takeIf { it.optString("kty") == "EC" && it.optString("crv") == "P-256" }

    if (hint.credentialStore == "remoteDpopTokens") {
      // A relay token belongs to an account and a key. JavaScript restores the saved account
      // before Clerk loads, so the socket is only useful, and only allowed, for that account.
      if (hint.scheme != "DPoP") return null
      val jwk = signingKey() ?: return null
      val account = readSecure(RELAY_ACCOUNT_KEY)?.takeIf(String::isNotEmpty) ?: return null
      val stored = objects("remoteDpopTokens")
        .firstOrNull { it.optString("environmentId") == hint.credentialKey } ?: return null
      if (stored.optString("accountId") != account) return null
      if (stored.optString("dpopThumbprint") != thumbprint(jwk)) return null
      return dpop(stored.optString("accessToken"), stored.optDouble("expiresAtEpochMs"), jwk)
    }
    if (hint.credentialStore != "credentials") return null
    val secret = objects("credentials")
      .firstOrNull { it.optString("connectionId") == hint.credentialKey }
      ?.optJSONObject("credential") ?: return null
    return when (hint.scheme) {
      "Bearer" -> secret.optString("token").takeIf(String::isNotEmpty)
        ?.let { mapOf("authorization" to "Bearer $it") }
      "DPoP" -> dpop(
        secret.optString("accessToken"),
        if (secret.has("expiresAtEpochMs")) secret.optDouble("expiresAtEpochMs") else null,
        signingKey() ?: return null,
      )
      else -> null
    }
  }

  /** The RFC 7638 thumbprint a relay token is bound to. */
  private fun thumbprint(jwk: JSONObject): String {
    val canonical =
      "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"${jwk.optString("x")}\",\"y\":\"${jwk.optString("y")}\"}"
    return encode(MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray()))
  }

  /** The RFC 9449 proof JavaScript mints for an upgrade: GET, the request URL as htu, ath of the token. */
  private fun dpopProof(url: String, accessToken: String, jwk: JSONObject): String? = runCatching {
    val target = SocketTarget.parse(url) ?: return null
    val secure = target.scheme == "wss"
    val port = if (target.port == (if (secure) 443 else 80)) "" else ":${target.port}"
    val host = if (target.host.contains(':')) "[${target.host.removePrefix("[").removeSuffix("]")}]" else target.host
    val htu = "${if (secure) "https" else "http"}://$host$port${target.path}"
    val header = JSONObject()
      .put("typ", "dpop+jwt")
      .put("alg", "ES256")
      .put(
        "jwk",
        JSONObject().put("kty", "EC").put("crv", "P-256")
          .put("x", jwk.getString("x")).put("y", jwk.getString("y")),
      )
    val payload = JSONObject()
      .put("htm", "GET")
      .put("htu", htu)
      .put("jti", UUID.randomUUID().toString())
      .put("iat", System.currentTimeMillis() / 1000)
      .put("ath", encode(MessageDigest.getInstance("SHA-256").digest(accessToken.toByteArray())))
    val signingInput =
      "${encode(header.toString().toByteArray())}.${encode(payload.toString().toByteArray())}"
    val parameters = AlgorithmParameters.getInstance("EC").run {
      init(ECGenParameterSpec("secp256r1"))
      getParameterSpec(ECParameterSpec::class.java)
    }
    val key = KeyFactory.getInstance("EC").generatePrivate(
      ECPrivateKeySpec(BigInteger(1, Base64.decode(jwk.getString("d"), URL_SAFE)), parameters),
    )
    val signer = Signature.getInstance("SHA256withECDSA")
    signer.initSign(key)
    signer.update(signingInput.toByteArray())
    "$signingInput.${encode(derToRaw(signer.sign()))}"
  }.getOrNull()

  private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, URL_SAFE)

  private fun fixed(value: BigInteger): ByteArray {
    val bytes = value.toByteArray()
    return when {
      bytes.size == 32 -> bytes
      bytes.size > 32 -> bytes.copyOfRange(bytes.size - 32, bytes.size)
      else -> ByteArray(32 - bytes.size) + bytes
    }
  }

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
}

/**
 * A socket opened at launch, before JavaScript loads. It sends the saved first requests when it
 * opens and holds the replies until [HybridT3WebSocket] takes it over. Unclaimed, it closes
 * after the TTL, and JavaScript dials as usual.
 */
internal class EarlyWebSocket(
  request: Request,
  val target: SocketTarget,
  val authorization: String,
  frames: List<String>,
) : WebSocketListener() {
  class Claim(val opened: Boolean, val sentFrames: List<String>)

  private val lock = Any()
  private var frames = frames
  private val sentFrames = ArrayList<String>()
  private val buffered = ArrayList<SocketMessage>()
  private var bufferedBytes = 0
  private var isOpened = false
  private var isFinished = false
  private var owner: HybridT3WebSocket? = null
  private var timeout: ScheduledFuture<*>? = null
  val socket: WebSocket = HybridT3WebSocket.client.newWebSocket(request, this)

  init {
    timeout = timer.schedule({ expire() }, TTL_MS, TimeUnit.MILLISECONDS)
  }

  /**
   * Hands the socket to [owner], or null when it already ended. The replies held so far reach
   * the owner before any later one.
   */
  fun claim(owner: HybridT3WebSocket): Claim? = synchronized(lock) {
    if (this.owner != null || isFinished) return null
    this.owner = owner
    timeout?.cancel(false)
    owner.adoptEarly(isOpened, buffered.toList())
    buffered.clear()
    bufferedBytes = 0
    // JavaScript often claims before the socket opens. The requests still go out the moment it
    // does, ahead of anything JavaScript sends, so they count as sent either way.
    Claim(isOpened, sentFrames + frames)
  }

  private fun expire() {
    synchronized(lock) {
      if (owner != null || isFinished) return
      isFinished = true
      buffered.clear()
    }
    socket.cancel()
  }

  override fun onOpen(webSocket: WebSocket, response: Response) {
    val owner = synchronized(lock) {
      if (isFinished || isOpened) return
      isOpened = true
      // Under the lock, so a claim sees exactly the requests that went out.
      for (frame in frames) {
        sentFrames.add(frame)
        webSocket.send(frame)
      }
      frames = emptyList()
      owner
    }
    owner?.handleOpen()
  }

  override fun onMessage(webSocket: WebSocket, text: String) = receive(SocketMessage.Text(text))

  override fun onMessage(webSocket: WebSocket, bytes: ByteString) =
    receive(SocketMessage.Binary(bytes.toByteArray()))

  private fun receive(message: SocketMessage) {
    val owner = synchronized(lock) {
      if (isFinished) return
      if (owner == null) {
        if (buffered.size >= MAX_BUFFERED_FRAMES || bufferedBytes + message.byteCount > MAX_BUFFERED_BYTES) {
          // A stream with a hole in it is worse than no socket.
          isFinished = true
          buffered.clear()
          null
        } else {
          buffered.add(message)
          bufferedBytes += message.byteCount
          return
        }
      } else {
        owner
      }
    }
    if (owner == null) socket.cancel() else owner.handleMessage(message)
  }

  override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
    webSocket.close(1000, null)
  }

  override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
    finish(if (code == 1000 || code == 1001) null else reason.ifEmpty { "WebSocket closed ($code)" }, null)
  }

  override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
    finish(t.message ?: response?.message ?: t.javaClass.simpleName, response?.code)
  }

  private fun finish(error: String?, status: Int?) {
    val owner = synchronized(lock) {
      if (isFinished) return
      isFinished = true
      buffered.clear()
      timeout?.cancel(false)
      owner
    }
    owner?.finishFromTransport(error, status)
  }

  companion object {
    const val MAX_BUFFERED_FRAMES = 512
    const val MAX_BUFFERED_BYTES = 4 * 1024 * 1024
    private const val TTL_MS = 5_000L
    private val timer = Executors.newSingleThreadScheduledExecutor { runnable ->
      Thread(runnable, "t3-early-socket").apply { isDaemon = true }
    }
  }
}

/**
 * The sockets opened at launch. A socket opens once its host answered the descriptor with the
 * expected environment. Only a key-bound token going to TLS or loopback opens without that read,
 * as it does in JavaScript. Either way the address comes from a hint JavaScript saved, and is
 * dialed only while the catalog still holds that route.
 */
internal object AndroidEarlySockets {
  private class Hinted(val hint: LaunchHint, val target: SocketTarget, val headers: Map<String, String>)

  private val lock = Any()
  private val sockets = ArrayList<EarlyWebSocket>()
  private var awaitingDescriptor: List<Hinted> = emptyList()

  /** Call with the stored catalog before the descriptors are fetched. */
  fun start(context: Context, catalogRaw: String, readSecure: (String) -> String?) {
    val hints = LaunchHint.read(context)
    if (hints.isEmpty()) return
    val catalog = runCatching { JSONObject(catalogRaw) }.getOrNull() ?: return
    val hinted = hints.mapNotNull { hint ->
      if (!EarlySocketRoute.isSavedRoute(hint, catalog)) return@mapNotNull null
      val target = SocketTarget.parse(hint.url) ?: return@mapNotNull null
      val headers = EarlyCredential.headers(hint, catalog, readSecure) ?: return@mapNotNull null
      Hinted(hint, target, headers)
    }
    val (immediate, verified) = hinted.partition { it.hint.opensBeforeDescriptor() }
    synchronized(lock) { awaitingDescriptor = verified }
    immediate.forEach(::open)
  }

  /** A host answered its descriptor. It only vouches for the address it was read from. */
  fun descriptorReceived(descriptorUrl: String, status: Int, body: String) {
    if (status != 200) return
    val descriptor = runCatching { JSONObject(body) }.getOrNull() ?: return
    if (descriptor.optInt("orchestrationProtocolVersion") != 2) return
    val uri = runCatching { URI(descriptorUrl) }.getOrNull() ?: return
    val secure = uri.scheme.equals("https", ignoreCase = true)
    val host = uri.host?.lowercase() ?: return
    val port = if (uri.port != -1) uri.port else if (secure) 443 else 80
    val matched = synchronized(lock) {
      val (matched, rest) = awaitingDescriptor.partition {
        it.hint.environmentId == descriptor.optString("environmentId") &&
          it.target.host == host &&
          it.target.port == port &&
          (it.target.scheme == "wss") == secure
      }
      awaitingDescriptor = rest
      matched
    }
    matched.forEach(::open)
  }

  /**
   * The early socket JavaScript's dial replaces: the same address, authorization and
   * negotiated parameters.
   */
  fun take(url: String, headers: Map<String, String>): EarlyWebSocket? {
    val authorization = headers.entries.firstOrNull { it.key.equals("authorization", ignoreCase = true) }?.value
      ?: return null
    val target = SocketTarget.parse(url) ?: return null
    val query = target.negotiatedQuery()
    return synchronized(lock) {
      val index = sockets.indexOfFirst {
        it.authorization == authorization && it.target.hasSameAddress(target) &&
          it.target.negotiatedQuery() == query
      }
      if (index == -1) null else sockets.removeAt(index)
    }
  }

  private fun open(hinted: Hinted) {
    val authorization = hinted.headers["authorization"] ?: return
    val builder = Request.Builder().url(
      if (hinted.target.scheme == "wss") "https://" + hinted.hint.url.substring(6)
      else "http://" + hinted.hint.url.substring(5),
    )
    for ((name, value) in hinted.headers) builder.header(name, value)
    Log.phase("Native WebSocket preconnect started")
    val socket = runCatching {
      EarlyWebSocket(builder.build(), hinted.target, authorization, hinted.hint.bootstrapFrames)
    }.getOrNull() ?: return
    synchronized(lock) { sockets.add(socket) }
  }

  private object Log {
    fun phase(phase: String) {
      android.util.Log.i("T3Startup", "phase=$phase t=${SystemClock.elapsedRealtime()}")
    }
  }
}
