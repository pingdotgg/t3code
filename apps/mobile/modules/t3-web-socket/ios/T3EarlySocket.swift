import CryptoKit
import ExpoModulesCore
import Foundation
import Security
import UIKit

/// Starts the early socket when a launch first comes to the foreground.
public final class T3EarlySocketSubscriber: ExpoAppDelegateSubscriber {
  private var launchedAt: TimeInterval?

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // A prewarmed process may sit for minutes before the user opens the app.
    if ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" {
      launchedAt = ProcessInfo.processInfo.systemUptime
    }
    return true
  }

  // Under the scene life cycle the app is still in the background at didFinishLaunching, so a
  // background launch shows only here: it never comes to the foreground soon after.
  public func applicationWillEnterForeground(_ application: UIApplication) {
    guard let launchedAt else { return }
    self.launchedAt = nil
    guard ProcessInfo.processInfo.systemUptime - launchedAt < 5 else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      T3EarlySocket.shared.start()
    }
  }
}

enum T3EarlySocketEvent {
  case open
  case message(URLSessionWebSocketTask.Message)
  case receiveFailed(Error)
  case closed(URLSessionWebSocketTask.CloseCode, Data?)
  case completed(Error?)
}

/// What JS saved for this socket. Secrets stay in the Keychain catalog that `credential` names.
private struct LaunchHint: Codable {
  struct Credential: Codable {
    let store: String
    let key: String
  }

  let url: String
  let protocols: [String]
  let environmentId: String
  let scheme: String
  let credential: Credential
}

/// The parts of the JS connection catalog (`t3code.connection-catalog.v1`) the early socket reads.
private struct Catalog: Decodable {
  struct Target: Decodable {
    let environmentId: String
  }

  struct Secret: Decodable {
    let token: String?
    let accessToken: String?
    let expiresAtEpochMs: Double?
  }

  struct StoredCredential: Decodable {
    let connectionId: String
    let credential: Secret
  }

  struct RelayToken: Decodable {
    let environmentId: String
    let accessToken: String
    let expiresAtEpochMs: Double
  }

  let targets: [Target]
  let credentials: [StoredCredential]
  let remoteDpopTokens: [RelayToken]
  let disabledEnvironmentIds: [String]?
}

private struct PrivateJwk: Decodable {
  let kty: String
  let crv: String
  let x: String
  let y: String
  let d: String
}

/// The RPC socket to the last used environment, opened at process start before the JS bundle
/// evaluates. It is one attempt: JS claims it, or it closes after 10 s and JS dials as usual.
final class T3EarlySocket: NSObject, URLSessionWebSocketDelegate {
  static let shared = T3EarlySocket()

  private static let hintKey = "t3.earlySocket.hint"
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let dpopKeyKey = "t3code.cloud.dpop-proof-key"

  private let lock = NSLock()
  private let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var url = ""
  private var protocols: [String] = []
  private var authorization = ""
  private var outcome = "none"
  private var startedAt: TimeInterval?
  private var openedAt: TimeInterval?
  private var buffer: [T3EarlySocketEvent] = []
  private var sink: ((T3EarlySocketEvent) -> Void)?

  // MARK: Hint

  static func saveHint(_ json: String) {
    UserDefaults.standard.set(json, forKey: hintKey)
  }

  static func forgetHint(environmentId: String) {
    guard let hint = readHint(), hint.environmentId == environmentId else { return }
    UserDefaults.standard.removeObject(forKey: hintKey)
  }

  private static func readHint() -> LaunchHint? {
    guard let json = UserDefaults.standard.string(forKey: hintKey) else { return nil }
    return try? JSONDecoder().decode(LaunchHint.self, from: Data(json.utf8))
  }

  // MARK: Launch

  func start() {
    guard let hint = Self.readHint(), let request = Self.request(for: hint) else { return }
    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = 128 * 1024 * 1024
    let started = withLock { () -> Bool in
      guard outcome == "none" else { return false }
      self.session = session
      self.task = task
      url = hint.url
      protocols = hint.protocols
      authorization = request.value(forHTTPHeaderField: "authorization") ?? ""
      outcome = "pending"
      startedAt = ProcessInfo.processInfo.systemUptime
      return true
    }
    guard started else {
      session.invalidateAndCancel()
      return
    }
    task.resume()
    receive(task)
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [weak self] in
      self?.giveUp("timeout")
    }
  }

  /// The upgrade request JS would send, or nil when the hint is unsafe or its credential is gone.
  private static func request(for hint: LaunchHint) -> URLRequest? {
    guard let url = URL(string: hint.url), let host = url.host else { return nil }
    let loopback = host == "localhost" || host == "::1" || host.hasPrefix("127.")
    // A plain ws address can reach another machine, so its descriptor must answer first.
    guard url.scheme == "wss" || (url.scheme == "ws" && loopback) else { return nil }
    guard
      let catalogJson = readKeychain(catalogKey),
      let catalog = try? JSONDecoder().decode(Catalog.self, from: catalogJson),
      catalog.targets.contains(where: { $0.environmentId == hint.environmentId }),
      !(catalog.disabledEnvironmentIds ?? []).contains(hint.environmentId),
      let token = token(in: catalog, for: hint)
    else { return nil }

    var request = URLRequest(url: url)
    request.setValue("\(hint.scheme) \(token)", forHTTPHeaderField: "authorization")
    if hint.scheme == "DPoP" {
      guard let proof = dpopProof(url: url, accessToken: token) else { return nil }
      request.setValue(proof, forHTTPHeaderField: "dpop")
    }
    if !hint.protocols.isEmpty {
      request.setValue(hint.protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
    }
    return request
  }

  private static func token(in catalog: Catalog, for hint: LaunchHint) -> String? {
    let token: String?
    let expiresAt: Double?
    switch (hint.credential.store, hint.scheme) {
    case ("credentials", "Bearer"):
      token = catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential.token
      expiresAt = nil
    case ("credentials", "DPoP"):
      let secret = catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential
      token = secret?.accessToken
      expiresAt = secret?.expiresAtEpochMs
    case ("remoteDpopTokens", "DPoP"):
      let stored = catalog.remoteDpopTokens.first { $0.environmentId == hint.credential.key }
      token = stored?.accessToken
      expiresAt = stored?.expiresAtEpochMs
    default:
      return nil
    }
    // JS renews a token this close to expiry before it connects, so this socket would go unused.
    if let expiresAt, expiresAt < (Date().timeIntervalSince1970 + 60) * 1000 { return nil }
    return token
  }

  /// Reads an expo-secure-store item. A locked device refuses the read, so the launch does nothing.
  private static func readKeychain(_ key: String) -> Data? {
    for service in ["app:no-auth", "app"] {
      let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrGeneric as String: Data(key.utf8),
        kSecAttrAccount as String: Data(key.utf8),
        kSecMatchLimit as String: kSecMatchLimitOne,
        kSecReturnData as String: kCFBooleanTrue as Any,
      ]
      var item: CFTypeRef?
      if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data {
        return data
      }
    }
    return nil
  }

  /// The RFC 9449 proof JS mints for an upgrade: GET, the request URL as htu, ath of the token.
  private static func dpopProof(url: URL, accessToken: String) -> String? {
    guard
      let keyJson = readKeychain(dpopKeyKey),
      let jwk = try? JSONDecoder().decode(PrivateJwk.self, from: keyJson),
      jwk.kty == "EC", jwk.crv == "P-256",
      let d = base64UrlDecode(jwk.d), let x = base64UrlDecode(jwk.x), let y = base64UrlDecode(jwk.y),
      let key = try? P256.Signing.PrivateKey(rawRepresentation: d),
      key.publicKey.x963Representation == Data([0x04]) + x + y,
      var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    else { return nil }
    let secure = components.scheme == "wss"
    components.scheme = secure ? "https" : "http"
    if components.port == (secure ? 443 : 80) { components.port = nil }
    if components.percentEncodedPath.isEmpty { components.percentEncodedPath = "/" }
    components.query = nil
    components.fragment = nil
    guard let htu = components.string else { return nil }

    let header: [String: Any] = [
      "typ": "dpop+jwt",
      "alg": "ES256",
      "jwk": ["kty": jwk.kty, "crv": jwk.crv, "x": jwk.x, "y": jwk.y],
    ]
    let payload: [String: Any] = [
      "htm": "GET",
      "htu": htu,
      "jti": UUID().uuidString.lowercased(),
      "iat": Int(Date().timeIntervalSince1970),
      "ath": base64UrlEncode(Data(SHA256.hash(data: Data(accessToken.utf8)))),
    ]
    guard
      let headerData = try? JSONSerialization.data(withJSONObject: header, options: [.withoutEscapingSlashes]),
      let payloadData = try? JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes]),
      let signature = try? key.signature(for: Data("\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData))".utf8))
    else { return nil }
    return "\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData)).\(base64UrlEncode(signature.rawRepresentation))"
  }

  private static func base64UrlEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func base64UrlDecode(_ value: String) -> Data? {
    var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    return Data(base64Encoded: base64)
  }

  // MARK: Claim

  /// The task when JS would open the same socket. Called on the JS thread.
  func claim(url: String, protocols: [String], authorization: String?) -> URLSessionWebSocketTask? {
    let (task, abandon) = withLock { () -> (URLSessionWebSocketTask?, Bool) in
      guard outcome == "pending", let task else { return (nil, false) }
      if self.url == url, self.protocols == protocols, self.authorization == authorization {
        outcome = "claimed"
        return (task, false)
      }
      // Another address may still claim it; the same address with another credential will not.
      return (nil, URL(string: self.url)?.host == URL(string: url)?.host)
    }
    if abandon { giveUp("mismatch") }
    return task
  }

  /// Replays the buffered events in order, then forwards live ones. Runs on the delegate queue,
  /// where every event arrives, so no live event can pass a buffered one.
  func attach(_ sink: @escaping (T3EarlySocketEvent) -> Void) {
    queue.addOperation { [weak self] in
      guard let self else { return }
      let events = self.withLock { () -> [T3EarlySocketEvent] in
        let events = self.buffer
        self.buffer = []
        self.sink = sink
        return events
      }
      events.forEach(sink)
    }
  }

  func status() -> [String: Any] {
    withLock { () -> [String: Any] in
      let now = ProcessInfo.processInfo.systemUptime
      var status: [String: Any] = ["outcome": outcome]
      if let startedAt { status["startedMsAgo"] = (now - startedAt) * 1000 }
      if let openedAt { status["openedMsAgo"] = (now - openedAt) * 1000 }
      return status
    }
  }

  /// Closes the socket when JS has not claimed it. The supervisor never hears of it.
  func giveUp(_ reason: String) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      guard outcome == "pending" else { return nil }
      outcome = reason
      buffer = []
      return (task, session)
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  // MARK: Events

  private func receive(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        self.deliver(.message(message))
        self.receive(task)
      case .failure(let error):
        self.deliver(.receiveFailed(error))
      }
    }
  }

  private func deliver(_ event: T3EarlySocketEvent) {
    let (sink, unclaimedEnd) = withLock { () -> (((T3EarlySocketEvent) -> Void)?, (URLSessionWebSocketTask?, URLSession?)?) in
      if let sink { return (sink, nil) }
      let ending: Bool
      switch event {
      case .receiveFailed, .closed, .completed: ending = true
      case .open, .message: ending = false
      }
      if ending && outcome == "pending" {
        // A refused or dropped upgrade before the claim stays out of the JS retry logic.
        let status = (task?.response as? HTTPURLResponse)?.statusCode
        outcome = status != nil && status != 101 ? "refused" : "closed"
        buffer = []
        return (nil, (task, session))
      }
      if outcome == "pending" || outcome == "claimed" { buffer.append(event) }
      return (nil, nil)
    }
    if let sink {
      sink(event)
    } else if let ended = unclaimedEnd {
      ended.0?.cancel()
      ended.1?.finishTasksAndInvalidate()
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    withLock { openedAt = ProcessInfo.processInfo.systemUptime }
    deliver(.open)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    deliver(.closed(closeCode, reason))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    deliver(.completed(error))
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
