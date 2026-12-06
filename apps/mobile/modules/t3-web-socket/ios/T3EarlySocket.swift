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
    startIfFreshLaunch()
  }

  // Non-scene cold launches fire applicationDidBecomeActive without applicationWillEnterForeground.
  public func applicationDidBecomeActive(_ application: UIApplication) {
    startIfFreshLaunch()
  }

  private func startIfFreshLaunch() {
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
  case receiveFailed(URLSessionWebSocketTask, Error)
  case closed(URLSessionWebSocketTask.CloseCode, Data?)
  case completed(URLSessionTask, Error?)
}

struct EarlyClaim {
  let task: URLSessionWebSocketTask
  let alreadyOpen: Bool
}

private struct PrivateJwk: Decodable {
  let kty: String
  let crv: String
  let x: String
  let y: String
  let d: String
}

/// The RPC socket to the last used environment, opened at process start before the JS bundle
/// evaluates. It sends nothing, so the server sends nothing before JS claims it. It is one
/// attempt: JS claims it, or it closes (on any failure, unexpected frame, or after 10 s) and JS
/// dials as usual.
final class T3EarlySocket: NSObject, URLSessionWebSocketDelegate {
  static let shared = T3EarlySocket()

  private static let hintKey = "t3.earlySocket.hint"
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let dpopKeyKey = "t3code.cloud.dpop-proof-key"
  private static let relayAccountKey = "t3code.cloud.relay-account"

  private let lock = NSLock()
  private let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var target: SocketTarget?
  private var environmentId = ""
  private var credentialStore = ""
  private var protocols: [String] = []
  private var authorization = ""
  private var outcome = "none"
  private var starting = false
  private var relayForgotten = false
  private var jsBooted = false
  private var isOpen = false
  private var sink: ((T3EarlySocketEvent) -> Void)?

  // MARK: Hint

  static func saveHint(_ json: String) {
    guard
      let data = json.data(using: .utf8),
      let hint = try? JSONDecoder().decode(LaunchHint.self, from: data),
      hint.scheme == "DPoP",
      let url = URL(string: hint.url),
      isSecureOrLoopback(url)
    else { return }
    UserDefaults.standard.set(json, forKey: hintKey)
  }

  static func forgetHint(environmentId: String) {
    if let hint = readHint(), hint.environmentId == environmentId {
      UserDefaults.standard.removeObject(forKey: hintKey)
    }
    shared.giveUpIfEnvironment(environmentId, reason: "forgotten")
  }

  static func forgetRelayHint() {
    if let hint = readHint(), hint.credential.store == "remoteDpopTokens" {
      UserDefaults.standard.removeObject(forKey: hintKey)
    }
    shared.giveUpRelay(reason: "forgotten")
  }

  private static func readHint() -> LaunchHint? {
    guard
      let json = UserDefaults.standard.string(forKey: hintKey),
      let data = json.data(using: .utf8)
    else { return nil }
    return try? JSONDecoder().decode(LaunchHint.self, from: data)
  }

  // MARK: Launch

  /// Prevents a late foreground callback from dialing a duplicate socket once JS is active.
  func markJsActive() {
    withLock {
      jsBooted = true
    }
  }

  func start() {
    let canStart = withLock { () -> Bool in
      guard !jsBooted, outcome == "none", !starting else { return false }
      starting = true
      return true
    }
    guard canStart else { return }

    guard
      let hint = Self.readHint(),
      let target = SocketTarget(urlString: hint.url),
      let request = Self.request(for: hint)
    else {
      withLock { starting = false }
      return
    }

    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = 128 * 1024 * 1024

    let started = withLock { () -> Bool in
      starting = false
      guard !jsBooted, outcome == "none" else { return false }
      if hint.credential.store == "remoteDpopTokens", relayForgotten {
        return false
      }
      self.session = session
      self.task = task
      self.target = target
      self.environmentId = hint.environmentId
      self.credentialStore = hint.credential.store
      self.protocols = hint.protocols
      self.authorization = request.value(forHTTPHeaderField: "authorization") ?? ""
      self.outcome = "pending"
      task.resume()
      receive(task)
      return true
    }
    guard started else {
      session.invalidateAndCancel()
      return
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [weak self] in
      self?.giveUp("timeout")
    }
  }

  private static func isLoopbackHost(_ rawHost: String) -> Bool {
    var host = rawHost.lowercased()
    if host.hasPrefix("["), host.hasSuffix("]") {
      host = String(host.dropFirst().dropLast())
    }
    while host.hasSuffix(".") {
      host.removeLast()
    }
    if host == "localhost" || host == "::1" { return true }
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return false }
    let octets = parts.compactMap { part -> Int? in
      guard !part.isEmpty, part.allSatisfy(\.isASCII), part.allSatisfy(\.isNumber) else { return nil }
      return Int(part)
    }
    guard octets.count == 4, octets.allSatisfy({ (0...255).contains($0) }) else { return false }
    return octets[0] == 127
  }

  private static func isSecureOrLoopback(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else {
      return false
    }
    return scheme == "wss" || (scheme == "ws" && isLoopbackHost(host))
  }

  /// The upgrade request JS would send, or nil when the hint is unsafe or its credential is gone.
  private static func request(for hint: LaunchHint) -> URLRequest? {
    // Only key-bound DPoP credentials may dial before JS verifies /.well-known/t3/environment.
    guard hint.scheme == "DPoP" else { return nil }
    guard let url = URL(string: hint.url), isSecureOrLoopback(url) else { return nil }
    guard
      let catalogJson = readKeychain(catalogKey),
      let catalog = try? JSONDecoder().decode(Catalog.self, from: catalogJson)
    else { return nil }
    guard T3EarlySocketRoute.isSavedRoute(hint, in: catalog) else {
      // The route is gone, disabled or moved since the hint was written. JS dials as usual and
      // writes a fresh hint once a connection validates.
      UserDefaults.standard.removeObject(forKey: hintKey)
      return nil
    }
    guard
      let signingKey = loadDpopSigningKey(),
      let token = token(in: catalog, for: hint, proofKeyThumbprint: signingKey.thumbprint),
      let proof = dpopProof(url: url, accessToken: token, signingKey: signingKey)
    else { return nil }

    var request = URLRequest(url: url)
    request.setValue("DPoP \(token)", forHTTPHeaderField: "authorization")
    request.setValue(proof, forHTTPHeaderField: "dpop")
    if !hint.protocols.isEmpty {
      request.setValue(hint.protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
    }
    return request
  }

  private static func token(
    in catalog: Catalog,
    for hint: LaunchHint,
    proofKeyThumbprint: String
  ) -> String? {
    let token: String?
    let expiresAt: Double?
    switch (hint.credential.store, hint.scheme) {
    case ("credentials", "DPoP"):
      let secret = catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential
      token = secret?.accessToken
      expiresAt = secret?.expiresAtEpochMs
    case ("remoteDpopTokens", "DPoP"):
      // Require the saved relay account marker and proof-key thumbprint to match JS validation.
      guard
        let accountData = readKeychain(relayAccountKey),
        let activeAccountId = String(data: accountData, encoding: .utf8),
        !activeAccountId.isEmpty,
        let stored = catalog.remoteDpopTokens.first(where: { $0.environmentId == hint.credential.key }),
        stored.accountId == activeAccountId,
        stored.dpopThumbprint == proofKeyThumbprint
      else { return nil }
      token = stored.accessToken
      expiresAt = stored.expiresAtEpochMs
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

  private struct DpopSigningKey {
    let jwk: PrivateJwk
    let key: P256.Signing.PrivateKey
    let thumbprint: String
  }

  /// Loads and validates the stored P-256 DPoP keypair and computes its RFC 7638 JWK thumbprint.
  private static func loadDpopSigningKey() -> DpopSigningKey? {
    guard
      let keyJson = readKeychain(dpopKeyKey),
      let jwk = try? JSONDecoder().decode(PrivateJwk.self, from: keyJson),
      jwk.kty == "EC", jwk.crv == "P-256",
      let d = base64UrlDecode(jwk.d), let x = base64UrlDecode(jwk.x), let y = base64UrlDecode(jwk.y),
      let key = try? P256.Signing.PrivateKey(rawRepresentation: d),
      key.publicKey.x963Representation == Data([0x04]) + x + y
    else { return nil }
    let canonical = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"\(jwk.x)\",\"y\":\"\(jwk.y)\"}"
    let thumbprint = base64UrlEncode(Data(SHA256.hash(data: Data(canonical.utf8))))
    return DpopSigningKey(jwk: jwk, key: key, thumbprint: thumbprint)
  }

  /// The RFC 9449 proof JS mints for an upgrade: GET, the request URL as htu, ath of the token.
  private static func dpopProof(url: URL, accessToken: String, signingKey: DpopSigningKey) -> String? {
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
    let secure = components.scheme?.lowercased() == "wss"
    components.scheme = secure ? "https" : "http"
    if components.port == (secure ? 443 : 80) { components.port = nil }
    if components.percentEncodedPath.isEmpty { components.percentEncodedPath = "/" }
    components.query = nil
    components.fragment = nil
    guard let htu = components.string else { return nil }

    let jwk = signingKey.jwk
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
      let signature = try? signingKey.key.signature(for: Data("\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData))".utf8))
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

  private func matchesLocked(url: String, protocols: [String], authorization: String?) -> Bool {
    guard
      let candidateTarget = SocketTarget(urlString: url),
      let currentTarget = target,
      let authorization,
      !authorization.isEmpty,
      !self.authorization.isEmpty
    else { return false }
    return currentTarget == candidateTarget
      && self.protocols == protocols
      && self.authorization == authorization
  }

  /// Hands the pending socket to JS when its target, protocols and authorization match. Later
  /// events go to `sink`. Returns nil when no socket is pending or it does not match.
  func claim(
    url: String,
    protocols: [String],
    authorization: String?,
    sink: @escaping (T3EarlySocketEvent) -> Void
  ) -> EarlyClaim? {
    withLock { () -> EarlyClaim? in
      jsBooted = true
      // Never give up on mismatch: another environment on the same host may still claim it.
      guard
        outcome == "pending",
        let task,
        matchesLocked(url: url, protocols: protocols, authorization: authorization)
      else { return nil }
      outcome = "claimed"
      self.sink = sink
      return EarlyClaim(task: task, alreadyOpen: isOpen)
    }
  }

  func status() -> [String: Any] {
    withLock { () -> [String: Any] in ["outcome": outcome] }
  }

  /// Closes the socket when JS has not claimed it. The supervisor never hears of it.
  func giveUp(_ reason: String) {
    endPending(reason) { _ in true }
  }

  func giveUpIfEnvironment(_ environmentId: String, reason: String) {
    endPending(reason) { $0.environmentId == environmentId }
  }

  func giveUpRelay(reason: String) {
    withLock { relayForgotten = true }
    endPending(reason) { $0.credentialStore == "remoteDpopTokens" }
  }

  /// Tears down any pending or claimed early socket when the Expo module is destroyed.
  func invalidateOnModuleDestroy() {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?) in
      jsBooted = true
      if outcome == "pending" { outcome = "closed" }
      return clearResourcesLocked()
    }
    ended.0?.cancel(with: .goingAway, reason: nil)
    ended.1?.finishTasksAndInvalidate()
  }

  private func endPending(_ reason: String, when shouldEnd: (T3EarlySocket) -> Bool) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      guard outcome == "pending", shouldEnd(self) else { return nil }
      outcome = reason
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  /// The outcome for a pending socket that ended on its own: a refused upgrade or a close.
  private static func endedOutcome(_ task: URLSessionTask, isOpen: Bool) -> String {
    let status = (task.response as? HTTPURLResponse)?.statusCode
    return !isOpen && status != nil && status != 101 ? "refused" : "closed"
  }

  private func clearResourcesLocked() -> (URLSessionWebSocketTask?, URLSession?) {
    let existingTask = task
    let existingSession = session
    task = nil
    session = nil
    sink = nil
    credentialStore = ""
    authorization = ""
    return (existingTask, existingSession)
  }

  // MARK: Events

  private func receive(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        if self.handleMessage(message) { self.receive(task) }
      case .failure(let error):
        self.handleReceiveFailure(error, task: task)
      }
    }
  }

  /// Forwards a frame once claimed. A frame before the claim is unexpected, since this socket
  /// sent nothing, and JS would never see it, so the socket closes instead.
  private func handleMessage(_ message: URLSessionWebSocketTask.Message) -> Bool {
    let liveSink = withLock { sink }
    if let liveSink {
      liveSink(.message(message))
      return true
    }
    giveUp("closed")
    return false
  }

  private func handleReceiveFailure(_ error: Error, task failedTask: URLSessionWebSocketTask) {
    let liveSink = withLock { sink }
    if let liveSink {
      liveSink(.receiveFailed(failedTask, error))
      return
    }
    let isOpen = withLock { self.isOpen }
    giveUp(Self.endedOutcome(failedTask, isOpen: isOpen))
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    let liveSink = withLock { () -> ((T3EarlySocketEvent) -> Void)? in
      isOpen = true
      return sink
    }
    liveSink?(.open)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let liveSink = withLock { sink }
    if let liveSink {
      liveSink(.closed(closeCode, reason))
    } else {
      giveUp("closed")
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let claimed = withLock { () -> (((T3EarlySocketEvent) -> Void), URLSession?)? in
      guard let sink else { return nil }
      let existingSession = self.session
      self.session = nil
      self.task = nil
      self.sink = nil
      self.authorization = ""
      return (sink, existingSession)
    }
    if let claimed {
      claimed.0(.completed(task, error))
      claimed.1?.finishTasksAndInvalidate()
      return
    }
    let isOpen = withLock { self.isOpen }
    giveUp(Self.endedOutcome(task, isOpen: isOpen))
  }

  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    withLock {
      if self.session === session {
        self.session = nil
        self.task = nil
        self.sink = nil
      }
    }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
