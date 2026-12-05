public import Foundation
internal import Security
internal import os

/// Shared URLSession for cold-start descriptor prefetch and direct-header WebSockets so they
/// reuse the same TCP/TLS connection pool on local LAN hosts.
enum T3StartupNetwork {
  static let session: URLSession = {
    let config = URLSessionConfiguration.default
    config.waitsForConnectivity = false
    config.httpMaximumConnectionsPerHost = 6
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: config)
  }()
}

/// Reads the saved connection catalog in `AppDelegate` before Hermes finishes booting, prefetches
/// `/.well-known/t3/environment` for enabled LAN/direct environments in parallel, and opens their
/// sockets while JS is still booting.
///
/// A socket opens once its host answered the descriptor with the expected environment. Only a
/// key-bound token going to TLS or loopback opens without that read, as it does in JavaScript.
/// Either way the address comes from a hint JavaScript saved, and is dialed only while the
/// catalog still holds that route (`T3EarlySocketRoute`).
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
  }

  /// A saved route's socket, with the headers its credential gives it.
  private struct HintedSocket {
    let hint: LaunchHint
    let target: SocketTarget
    let headers: [String: String]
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

  private let lock = NSLock()
  private var entries: [String: Entry] = [:]
  private var earlySockets: [T3EarlyWebSocket] = []
  private var cachedCatalogLoaded = false
  private var cachedCatalogValue: String?

  private init() {}

  public func start() {
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      guard let raw = readCatalogRaw() else { return }
      var hinted = Self.hintedSockets(catalogJson: raw)
      for socket in hinted where T3EarlyCredential.opensBeforeDescriptor(socket.hint) {
        self.open(socket)
      }
      hinted.removeAll { T3EarlyCredential.opensBeforeDescriptor($0.hint) }
      for target in Self.directTargets(fromCatalogJson: raw).prefix(Self.maxPrefetchHosts) {
        self.beginPrefetch(target: target, hinted: hinted)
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

  /// The early socket JavaScript's dial replaces: the same address and authorization, and for
  /// a hinted socket the same parameters.
  func takeEarlySocket(url rawUrl: String, headers: [String: String]) -> T3EarlyWebSocket? {
    guard
      let authorization = headers.first(where: { $0.key.lowercased() == "authorization" })?.value,
      let target = SocketTarget(urlString: rawUrl)
    else { return nil }
    let query = Self.negotiatedQuery(rawUrl)
    return lock.withLock {
      let index = earlySockets.firstIndex { socket in
        guard socket.authorization == authorization, socket.target.hasSameAddress(as: target)
        else { return false }
        if socket.matchesQuery { return Self.negotiatedQuery(socket.target) == query }
        return headers.count == 1 && query["connectionMethod"] == "direct"
          && query["orchestrationProtocol"] == "2"
      }
      return index.map { earlySockets.remove(at: $0) }
    }
  }

  /// The parameters that change what the server sends. The owner ids only label the client,
  /// and the account one is missing until the cloud session has loaded.
  private static func negotiatedQuery(_ url: String) -> [String: String] {
    var items: [String: String] = [:]
    for item in URLComponents(string: url)?.queryItems ?? []
    where item.name != "clientOwner" && item.name != "clientDevice" {
      items[item.name] = item.value ?? ""
    }
    return items
  }

  private static func negotiatedQuery(_ target: SocketTarget) -> [String: String] {
    negotiatedQuery("ws://host/?\(target.query ?? "")")
  }

  private func open(_ socket: HintedSocket) {
    guard let url = URL(string: socket.hint.url),
      let authorization = socket.headers["authorization"]
    else { return }
    var request = URLRequest(url: url)
    for (name, value) in socket.headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    let early = T3EarlyWebSocket(
      request: request,
      target: socket.target,
      authorization: authorization,
      matchesQuery: true,
      frames: T3LaunchHints.bootstrapFrames(socket.hint),
      ttl: Self.prefetchTTL
    )
    lock.withLock { earlySockets.append(early) }
  }

  /// The hints whose route the catalog still holds and whose credential can be sent now.
  private static func hintedSockets(catalogJson raw: String) -> [HintedSocket] {
    let hints = T3LaunchHints.read()
    guard !hints.isEmpty,
      let catalog = try? JSONDecoder().decode(Catalog.self, from: Data(raw.utf8))
    else { return [] }
    return hints.compactMap { hint in
      guard T3EarlySocketRoute.isSavedRoute(hint, in: catalog),
        let target = SocketTarget(urlString: hint.url),
        let headers = T3EarlyCredential.headers(for: hint, in: catalog)
      else { return nil }
      return HintedSocket(hint: hint, target: target, headers: headers)
    }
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

  private func beginPrefetch(target: DirectTarget, hinted: [HintedSocket]) {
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
          self?.openVerifiedSocket(target: target, hinted: hinted, descriptorData: data)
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

  /// Opens the socket of a host that just answered for the expected environment.
  private func openVerifiedSocket(target: DirectTarget, hinted: [HintedSocket], descriptorData: Data) {
    guard let wsBaseUrl = target.wsBaseUrl,
      let json = try? JSONSerialization.jsonObject(with: descriptorData) as? [String: Any],
      let reportedId = json["environmentId"] as? String,
      reportedId == target.environmentId,
      let protocolVersion = json["orchestrationProtocolVersion"] as? Int,
      protocolVersion == 2,
      let wsUrl = Self.directWebSocketUrl(wsBaseUrl: wsBaseUrl),
      let verified = SocketTarget(urlString: wsUrl.absoluteString)
    else { return }

    // The descriptor only vouches for the address it was read from.
    if let socket = hinted.first(where: {
      $0.hint.environmentId == target.environmentId && $0.target.hasSameAddress(as: verified)
    }) {
      open(socket)
      return
    }
    // No hint yet, as on the first launch after an update: a paired bearer token still opens.
    guard let bearerToken = target.bearerToken, !bearerToken.isEmpty else { return }
    let authorization = "Bearer \(bearerToken)"
    var request = URLRequest(url: wsUrl)
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    let early = T3EarlyWebSocket(
      request: request,
      target: verified,
      authorization: authorization,
      matchesQuery: false,
      frames: [],
      ttl: Self.prefetchTTL
    )
    lock.withLock { earlySockets.append(early) }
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
      URLQueryItem(name: "clientCapabilities", value: "settingsSecretReferences,httpUsageLimitSources"),
    ]
    return components.url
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
    for item in credentials {
      guard let connectionId = item["connectionId"] as? String,
        let credential = item["credential"] as? [String: Any],
        credential["_tag"] as? String == "BearerConnectionCredential",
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
            bearerToken: tokenByConnectionId[connectionId]
          )
        )
      }
    }
    return result
  }
}
