public import Foundation
internal import Security
internal import os

/// Shared URLSession for the cold-start descriptor prefetch.
enum T3StartupNetwork {
  static let session: URLSession = {
    let config = URLSessionConfiguration.default
    config.waitsForConnectivity = false
    config.httpMaximumConnectionsPerHost = 6
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: config)
  }()

  /// A session per socket, invalid as soon as its one task ends: a socket opened after a network
  /// change must not inherit connection state from the network before it.
  static func webSocketTask(with request: URLRequest) -> URLSessionWebSocketTask {
    let session = URLSession(configuration: .ephemeral)
    let task = session.webSocketTask(with: request)
    session.finishTasksAndInvalidate()
    task.maximumMessageSize = 16 * 1024 * 1024
    return task
  }
}

/// Holds a pre-connected direct bearer WebSocket started immediately after descriptor verification
/// in `T3StartupPrefetch`, with race-free handoff into `HybridT3WebSocket`.
final class T3PreconnectedWebSocket: @unchecked Sendable {
  let task: URLSessionWebSocketTask
  let authorization: String
  private let delegate: T3PreconnectDelegate
  private let lock = NSLock()
  private var isOpened = false
  private var isCompleted = false
  private var completedError: Error?
  private weak var owner: HybridT3WebSocket?
  private var timeoutWorkItem: DispatchWorkItem?
  private static let launchLog = OSLog(subsystem: "com.t3tools.nitrotrial", category: .pointsOfInterest)

  init(request: URLRequest, authorization: String, ttl: TimeInterval) {
    self.authorization = authorization
    self.task = T3StartupNetwork.webSocketTask(with: request)
    self.delegate = T3PreconnectDelegate()
    self.delegate.owner = self
    self.task.delegate = self.delegate

    let timeout = DispatchWorkItem { [weak self] in
      guard let self else { return }
      let shouldCancel: Bool = self.lock.withLock {
        guard self.owner == nil, !self.isCompleted else { return false }
        self.isCompleted = true
        return true
      }
      if shouldCancel {
        self.task.cancel(with: .goingAway, reason: nil)
      }
    }
    self.timeoutWorkItem = timeout
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + ttl, execute: timeout)
    os_signpost(.event, log: Self.launchLog, name: "Startup phase", "%{public}@", "Native WebSocket preconnect started")
    self.task.resume()
  }

  func attach(owner: HybridT3WebSocket) -> (opened: Bool, completed: Bool, error: Error?)? {
    return lock.withLock {
      guard self.owner == nil, !self.isCompleted else { return nil }
      self.timeoutWorkItem?.cancel()
      self.timeoutWorkItem = nil
      self.owner = owner
      return (self.isOpened, self.isCompleted, self.completedError)
    }
  }

  fileprivate func handleOpen() {
    os_signpost(.event, log: Self.launchLog, name: "Startup phase", "%{public}@", "Native WebSocket preconnect opened")
    let attached: HybridT3WebSocket? = lock.withLock {
      guard !isCompleted else { return nil }
      isOpened = true
      return owner
    }
    attached?.didOpen()
  }

  fileprivate func handleComplete(error: Error?) {
    let attached: HybridT3WebSocket? = lock.withLock {
      guard !isCompleted else { return nil }
      isCompleted = true
      completedError = error
      timeoutWorkItem?.cancel()
      timeoutWorkItem = nil
      return owner
    }
    attached?.didComplete(error: error)
  }
}

private final class T3PreconnectDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  weak var owner: T3PreconnectedWebSocket?

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    owner?.handleOpen()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    owner?.handleComplete(error: nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    owner?.handleComplete(error: error)
  }
}

/// Reads the saved connection catalog in `AppDelegate` before Hermes finishes booting, prefetches
/// `/.well-known/t3/environment` for enabled LAN/direct environments in parallel, and immediately
/// pre-connects their verified direct-header WebSockets while JS is still booting.
public final class T3StartupPrefetch: @unchecked Sendable {
  public static let shared = T3StartupPrefetch()

  private static let keychainService = "com.t3tools.nitrotrial.secure-store"
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let prefetchTTL: TimeInterval = 5.0
  private static let maxPrefetchHosts = 4
  private static let launchLog = OSLog(subsystem: "com.t3tools.nitrotrial", category: .pointsOfInterest)

  private struct DirectTarget {
    let environmentId: String
    let descriptorUrl: URL
    let wsBaseUrl: URL?
    let bearerToken: String?
    /// This device already trusts a host key for it, so its token only goes through the tunnel.
    let hasHostKey: Bool
  }

  private final class Entry {
    let startedAt: Date
    let task: Task<PrefetchedHttpResponse?, Never>
    var completed = false
    var response: PrefetchedHttpResponse?

    init(startedAt: Date, task: Task<PrefetchedHttpResponse?, Never>) {
      self.startedAt = startedAt
      self.task = task
    }
  }

  private struct PreconnectedEntry {
    let startedAt: Date
    let socket: T3PreconnectedWebSocket
  }

  private let lock = NSLock()
  private var entries: [String: Entry] = [:]
  private var preconnectedSockets: [String: PreconnectedEntry] = [:]
  private var cachedCatalogLoaded = false
  private var cachedCatalogValue: String?

  private init() {}

  public func start() {
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      guard let raw = readCatalogRaw() else { return }
      let targets = Self.directTargets(fromCatalogJson: raw)
      guard !targets.isEmpty else { return }
      for target in targets.prefix(Self.maxPrefetchHosts) {
        self.beginPrefetch(target: target)
      }
    }
  }

  func cachedSecureItem(for key: String) -> (hit: Bool, value: String?) {
    guard key == Self.catalogKey else { return (false, nil) }
    return lock.withLock {
      cachedCatalogLoaded ? (true, cachedCatalogValue) : (false, nil)
    }
  }

  func invalidateSecureItem(for key: String) {
    guard key == Self.catalogKey else { return }
    lock.withLock {
      cachedCatalogLoaded = false
      cachedCatalogValue = nil
    }
  }

  func takeIfReady(url rawUrl: String) -> PrefetchedHttpResponse? {
    let key = Self.normalize(url: rawUrl)
    return lock.withLock {
      guard let entry = entries[key] else { return nil }
      guard Date().timeIntervalSince(entry.startedAt) <= Self.prefetchTTL else {
        entries.removeValue(forKey: key)
        return nil
      }
      guard entry.completed else { return nil }
      entries.removeValue(forKey: key)
      return entry.response
    }
  }

  func take(url rawUrl: String) async -> PrefetchedHttpResponse? {
    let key = Self.normalize(url: rawUrl)
    let entry: Entry? = lock.withLock {
      entries.removeValue(forKey: key)
    }
    guard let entry, Date().timeIntervalSince(entry.startedAt) <= Self.prefetchTTL else {
      return nil
    }
    return await entry.task.value
  }

  func takePreconnectedWebSocket(url rawUrl: String, headers: [String: String]) -> T3PreconnectedWebSocket? {
    guard headers.count == 1,
      let authEntry = headers.first(where: { $0.key.lowercased() == "authorization" }),
      let key = Self.webSocketMatchKey(url: rawUrl)
    else { return nil }

    let entry: PreconnectedEntry? = lock.withLock {
      guard let candidate = preconnectedSockets[key] else { return nil }
      guard candidate.socket.authorization == authEntry.value else { return nil }
      preconnectedSockets.removeValue(forKey: key)
      return candidate
    }
    guard let entry, Date().timeIntervalSince(entry.startedAt) <= Self.prefetchTTL else {
      return nil
    }
    return entry.socket
  }

  private func readCatalogRaw() -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.catalogKey,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    let value: String?
    if status == errSecSuccess, let data = result as? Data {
      value = String(decoding: data, as: UTF8.self)
    } else if status == errSecItemNotFound {
      value = nil
    } else {
      return nil
    }
    lock.withLock {
      cachedCatalogLoaded = true
      cachedCatalogValue = value
    }
    return value
  }

  private func beginPrefetch(target: DirectTarget) {
    let key = Self.normalize(url: target.descriptorUrl.absoluteString)
    let now = Date()
    var createdEntry: Entry?
    let task = Task<PrefetchedHttpResponse?, Never>(priority: .userInitiated) { [weak self] in
      os_signpost(.event, log: Self.launchLog, name: "Startup phase", "%{public}@", "Native descriptor prefetch started")
      var request = URLRequest(url: target.descriptorUrl)
      request.httpMethod = "GET"
      request.cachePolicy = .reloadIgnoringLocalCacheData
      request.timeoutInterval = 3.0
      let result: PrefetchedHttpResponse?
      do {
        let (data, response) = try await T3StartupNetwork.session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
          result = nil
          self?.completeEntry(key: key, expected: createdEntry, response: nil)
          return nil
        }
        os_signpost(.event, log: Self.launchLog, name: "Startup phase", "%{public}@", "Native descriptor prefetch received")
        if http.statusCode == 200 {
          self?.maybePreconnectWebSocket(target: target, descriptorData: data)
        }
        let body = String(decoding: data, as: UTF8.self)
        let contentType = http.value(forHTTPHeaderField: "Content-Type") ?? "application/json"
        result = PrefetchedHttpResponse(status: Double(http.statusCode), body: body, contentType: contentType)
      } catch {
        result = nil
      }
      self?.completeEntry(key: key, expected: createdEntry, response: result)
      return result
    }
    let entry = Entry(startedAt: now, task: task)
    createdEntry = entry
    lock.withLock {
      entries[key] = entry
    }
  }

  private func completeEntry(key: String, expected: Entry?, response: PrefetchedHttpResponse?) {
    lock.withLock {
      guard let entry = entries[key], entry === expected else { return }
      entry.response = response
      entry.completed = true
    }
  }

  private func maybePreconnectWebSocket(target: DirectTarget, descriptorData: Data) {
    guard let wsBaseUrl = target.wsBaseUrl,
      let bearerToken = target.bearerToken,
      !bearerToken.isEmpty,
      let json = try? JSONSerialization.jsonObject(with: descriptorData) as? [String: Any],
      let reportedId = json["environmentId"] as? String,
      reportedId == target.environmentId,
      let protocolVersion = json["orchestrationProtocolVersion"] as? Int,
      protocolVersion == 2,
      Self.mayConnectInPlain(
        host: wsBaseUrl.host, hasHostKey: target.hasHostKey || json["e2eeTunnelPin"] != nil)
    else { return }

    guard let wsUrl = Self.directWebSocketUrl(wsBaseUrl: wsBaseUrl),
      let matchKey = Self.webSocketMatchKey(url: wsUrl.absoluteString)
    else { return }

    let authorization = "Bearer \(bearerToken)"
    var request = URLRequest(url: wsUrl)
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    let preconnected = T3PreconnectedWebSocket(
      request: request,
      authorization: authorization,
      ttl: Self.prefetchTTL
    )
    lock.withLock {
      preconnectedSockets[matchKey] = PreconnectedEntry(startedAt: Date(), socket: preconnected)
    }
  }

  /// client-runtime's `secureEndpoint` rule: a host with a key is reached through its encrypted
  /// tunnel, and one without only on this device or over Tailscale. The token must not go out here
  /// where JavaScript would have refused to send it.
  static func mayConnectInPlain(host: String?, hasHostKey: Bool) -> Bool {
    guard let host = host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    else { return false }
    let ipv4 = host.split(separator: ".", omittingEmptySubsequences: false).map { UInt8($0) }
    let octets = ipv4.count == 4 ? ipv4.compactMap { $0 } : []
    if host == "localhost" || host == "::1" || (octets.count == 4 && octets[0] == 127) { return true }
    guard !hasHostKey else { return false }
    return host.hasSuffix(".ts.net")
      || (octets.count == 4 && octets[0] == 100 && (64...127).contains(octets[1]))
  }

  private static func directWebSocketUrl(wsBaseUrl: URL) -> URL? {
    guard var components = URLComponents(url: wsBaseUrl, resolvingAgainstBaseURL: false) else {
      return nil
    }
    if components.path.isEmpty || components.path == "/" {
      components.path = "/ws"
    }
    components.queryItems = [
      URLQueryItem(name: "clientSurface", value: "mobile"),
      URLQueryItem(name: "clientDeviceType", value: "phone"),
      URLQueryItem(name: "clientOs", value: "iOS"),
      URLQueryItem(name: "connectionMethod", value: "direct"),
      URLQueryItem(name: "orchestrationProtocol", value: "2"),
      URLQueryItem(name: "frameParts", value: "1"),
      URLQueryItem(name: "ackWindow", value: "4"),
      URLQueryItem(name: "clientCapabilities", value: "settingsSecretReferences,httpUsageLimitSources"),
    ]
    return components.url
  }

  private static func webSocketMatchKey(url: String) -> String? {
    guard let components = URLComponents(string: url),
      let scheme = components.scheme?.lowercased(),
      (scheme == "ws" || scheme == "wss"),
      let host = components.host?.lowercased()
    else { return nil }
    let port = components.port ?? (scheme == "wss" ? 443 : 80)
    let path = components.path.isEmpty ? "/" : components.path
    let items = Dictionary(
      (components.queryItems ?? []).map { ($0.name, $0.value ?? "") },
      uniquingKeysWith: { _, latest in latest }
    )
    guard items["connectionMethod"] == "direct",
      items["orchestrationProtocol"] == "2"
    else { return nil }
    let frameParts = items["frameParts"] ?? ""
    let ackWindow = items["ackWindow"] ?? "1"
    return "\(scheme)://\(host):\(port)\(path)?frameParts=\(frameParts)&ackWindow=\(ackWindow)"
  }

  private static func normalize(url: String) -> String {
    guard var components = URLComponents(string: url) else { return url }
    components.scheme = components.scheme?.lowercased()
    components.host = components.host?.lowercased()
    return components.string ?? url
  }

  private static func directTargets(fromCatalogJson raw: String) -> [DirectTarget] {
    guard let data = raw.data(using: .utf8),
      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return [] }

    let disabled = Set((json["disabledEnvironmentIds"] as? [String]) ?? [])
    let profiles = (json["profiles"] as? [[String: Any]]) ?? []
    var profileById: [String: (httpBaseUrl: String, wsBaseUrl: String?)] = [:]
    for profile in profiles {
      guard profile["_tag"] as? String == "BearerConnectionProfile",
        let connectionId = profile["connectionId"] as? String,
        let httpBaseUrl = profile["httpBaseUrl"] as? String
      else { continue }
      profileById[connectionId] = (httpBaseUrl, profile["wsBaseUrl"] as? String)
    }

    let credentials = (json["credentials"] as? [[String: Any]]) ?? []
    var tokenByConnectionId: [String: String] = [:]
    // Keyed by client-runtime's `e2eeHostPinKey`.
    var hostKeyIds = Set<String>()
    for item in credentials {
      guard let connectionId = item["connectionId"] as? String,
        let credential = item["credential"] as? [String: Any]
      else { continue }
      if credential["_tag"] as? String == "E2eeHostPin" {
        hostKeyIds.insert(connectionId)
        continue
      }
      guard credential["_tag"] as? String == "BearerConnectionCredential",
        let token = credential["token"] as? String
      else { continue }
      tokenByConnectionId[connectionId] = token
    }

    let targets = (json["targets"] as? [[String: Any]]) ?? []
    var result: [DirectTarget] = []
    var seen = Set<String>()
    for target in targets {
      guard target["_tag"] as? String == "BearerConnectionTarget",
        let environmentId = target["environmentId"] as? String,
        !disabled.contains(environmentId),
        let connectionId = target["connectionId"] as? String,
        let profile = profileById[connectionId],
        let baseUrl = URL(string: profile.httpBaseUrl),
        let descriptorUrl = URL(string: ".well-known/t3/environment", relativeTo: baseUrl)?.absoluteURL
      else { continue }
      let normalized = normalize(url: descriptorUrl.absoluteString)
      if seen.insert(normalized).inserted {
        let wsBaseUrl = profile.wsBaseUrl.flatMap(URL.init(string:))
        result.append(
          DirectTarget(
            environmentId: environmentId,
            descriptorUrl: descriptorUrl,
            wsBaseUrl: wsBaseUrl,
            bearerToken: tokenByConnectionId[connectionId],
            hasHostKey: hostKeyIds.contains("e2ee-pin:\(environmentId)")
          )
        )
      }
    }
    return result
  }
}
