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

struct EarlyBufferedMessage {
  let type: String
  let data: String

  var dictionary: [String: String] {
    ["type": type, "data": data]
  }
}

struct EarlyClaimSnapshot {
  let task: URLSessionWebSocketTask?
  let alreadyOpen: Bool
  let alreadyClosed: Bool
  let closeCode: Int?
  let closeReason: String?
  let sentBootstrapFrames: Int
  let sentBootstrapFramePayloads: [String]
  let bufferedMessages: [EarlyBufferedMessage]
  let bufferOverflowed: Bool
}

/// Normalized endpoint identity so claim matching compares full socket target components.
private struct SocketTarget: Equatable {
  let scheme: String
  let host: String
  let port: Int
  let path: String
  let query: String?

  init?(urlString: String) {
    guard
      let components = URLComponents(string: urlString),
      let rawScheme = components.scheme?.lowercased(),
      rawScheme == "wss" || rawScheme == "ws",
      let rawHost = components.host?.lowercased(),
      !rawHost.isEmpty
    else { return nil }
    self.scheme = rawScheme
    self.host = rawHost
    self.port = components.port ?? (rawScheme == "wss" ? 443 : 80)
    self.path = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
    self.query = components.percentEncodedQuery
  }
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
  let bootstrapFrames: [String]?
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
    let accountId: String?
    let accessToken: String
    let expiresAtEpochMs: Double
    let dpopThumbprint: String?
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
  private static let relayAccountKey = "t3code.cloud.relay-account"
  private static let maxBootstrapFrames = 8
  private static let maxBootstrapFrameBytes = 64 * 1024
  private static let maxBufferedFrames = 512
  private static let maxBufferedBytes = 4 * 1024 * 1024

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
  private var bootstrapFrames: [String] = []
  private var outcome = "none"
  private var starting = false
  private var relayForgotten = false
  private var jsBooted = false
  private var isOpen = false
  private var isClosed = false
  private var closeCode: Int?
  private var closeReason: String?
  private var sentBootstrapFrames = 0
  private var sentBootstrapFramePayloads: [String] = []
  private var startedAt: TimeInterval?
  private var openedAt: TimeInterval?
  private var bufferedMessages: [EarlyBufferedMessage] = []
  private var bufferedBytes = 0
  private var bufferOverflowed = false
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
    let validatedBootstrapFrames = Self.validateBootstrapFrames(hint.bootstrapFrames)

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
      self.bootstrapFrames = validatedBootstrapFrames
      self.outcome = "pending"
      self.startedAt = ProcessInfo.processInfo.systemUptime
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

  private static func isValidBootstrapFrame(_ frame: String) -> Bool {
    let trimmed = frame.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let data = Data(frame.utf8)
    guard data.count <= maxBootstrapFrameBytes else { return false }
    guard
      let object = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
      let frameTag = object["_tag"] as? String,
      frameTag == "Request",
      let id = object["id"] as? String,
      !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let rpcTag = object["tag"] as? String,
      !rpcTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return false }
    return true
  }

  private static func validateBootstrapFrames(_ frames: [String]?) -> [String] {
    guard let frames, !frames.isEmpty else { return [] }
    var valid: [String] = []
    valid.reserveCapacity(min(frames.count, maxBootstrapFrames))
    for frame in frames {
      guard valid.count < maxBootstrapFrames else { break }
      if isValidBootstrapFrame(frame) {
        valid.append(frame)
      }
    }
    return valid
  }

  /// The upgrade request JS would send, or nil when the hint is unsafe or its credential is gone.
  private static func request(for hint: LaunchHint) -> URLRequest? {
    // Only key-bound DPoP credentials may dial before JS verifies /.well-known/t3/environment.
    guard hint.scheme == "DPoP" else { return nil }
    guard let url = URL(string: hint.url), isSecureOrLoopback(url) else { return nil }
    guard
      let catalogJson = readKeychain(catalogKey),
      let catalog = try? JSONDecoder().decode(Catalog.self, from: catalogJson),
      catalog.targets.contains(where: { $0.environmentId == hint.environmentId }),
      !(catalog.disabledEnvironmentIds ?? []).contains(hint.environmentId),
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

  /// Synchronous check so JS can skip minting a redundant DPoP proof when an authenticated
  /// early socket for the same full target and authorization is already live or connecting.
  func hasMatchingEarlySocket(url: String, protocols: [String], authorization: String?) -> Bool {
    withLock {
      guard outcome == "pending", !isClosed, !bufferOverflowed else { return false }
      return matchesLocked(url: url, protocols: protocols, authorization: authorization)
    }
  }

  private struct ClaimResolution {
    let snapshot: EarlyClaimSnapshot?
    let sessionToInvalidate: URLSession?
  }

  private struct MessageResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let shouldContinue: Bool
    let taskToCancel: URLSessionWebSocketTask?
    let sessionToInvalidate: URLSession?
  }

  private struct ReceiveFailureResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let taskToCancel: URLSessionWebSocketTask?
    let sessionToInvalidate: URLSession?
  }

  private struct TerminationResolution {
    let liveSink: ((T3EarlySocketEvent) -> Void)?
    let sessionToInvalidate: URLSession?
  }

  /// Atomically claims the early socket, drains all buffered messages, and attaches the live
  /// event sink under a single lock so post-claim frames stream strictly after buffered ones.
  func claim(
    url: String,
    protocols: [String],
    authorization: String?,
    sink: @escaping (T3EarlySocketEvent) -> Void
  ) -> EarlyClaimSnapshot? {
    let resolution = withLock { () -> ClaimResolution in
      jsBooted = true
      guard outcome == "pending", !bufferOverflowed else {
        return ClaimResolution(snapshot: nil, sessionToInvalidate: nil)
      }
      guard matchesLocked(url: url, protocols: protocols, authorization: authorization) else {
        // Never abandon on mismatch: another environment on the same host may still claim it.
        return ClaimResolution(snapshot: nil, sessionToInvalidate: nil)
      }
      outcome = "claimed"
      self.bootstrapFrames = []
      let drainedMessages = bufferedMessages
      bufferedMessages = []
      bufferedBytes = 0
      let sentPayloads = sentBootstrapFramePayloads
      sentBootstrapFramePayloads = []
      let claimedTask = task
      let snapshot = EarlyClaimSnapshot(
        task: isClosed ? nil : claimedTask,
        alreadyOpen: isOpen,
        alreadyClosed: isClosed,
        closeCode: closeCode,
        closeReason: closeReason,
        sentBootstrapFrames: sentBootstrapFrames,
        sentBootstrapFramePayloads: sentPayloads,
        bufferedMessages: drainedMessages,
        bufferOverflowed: bufferOverflowed
      )
      if isClosed {
        let existingSession = session
        session = nil
        task = nil
        self.sink = nil
        self.authorization = ""
        return ClaimResolution(snapshot: snapshot, sessionToInvalidate: existingSession)
      }
      self.sink = sink
      return ClaimResolution(snapshot: snapshot, sessionToInvalidate: nil)
    }
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    return resolution.snapshot
  }

  func status() -> [String: Any] {
    withLock { () -> [String: Any] in
      let now = ProcessInfo.processInfo.systemUptime
      var status: [String: Any] = [
        "outcome": outcome,
        "sentBootstrapFrames": sentBootstrapFrames,
        "bufferOverflowed": bufferOverflowed,
      ]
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
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  func giveUpIfEnvironment(_ environmentId: String, reason: String) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      guard outcome == "pending", self.environmentId == environmentId else { return nil }
      outcome = reason
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
  }

  func giveUpRelay(reason: String) {
    let ended = withLock { () -> (URLSessionWebSocketTask?, URLSession?)? in
      relayForgotten = true
      guard outcome == "pending", credentialStore == "remoteDpopTokens" else { return nil }
      outcome = reason
      return clearResourcesLocked()
    }
    ended?.0?.cancel(with: .goingAway, reason: nil)
    ended?.1?.finishTasksAndInvalidate()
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

  private func clearResourcesLocked() -> (URLSessionWebSocketTask?, URLSession?) {
    let existingTask = task
    let existingSession = session
    task = nil
    session = nil
    sink = nil
    credentialStore = ""
    authorization = ""
    bootstrapFrames = []
    sentBootstrapFramePayloads = []
    bufferedMessages = []
    bufferedBytes = 0
    return (existingTask, existingSession)
  }

  // MARK: Events

  private func receive(_ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        let shouldContinue = self.handleMessage(message)
        if shouldContinue { self.receive(task) }
      case .failure(let error):
        self.handleReceiveFailure(error, task: task)
      }
    }
  }

  private func handleMessage(_ message: URLSessionWebSocketTask.Message) -> Bool {
    let resolution = withLock { () -> MessageResolution in
      if let sink {
        return MessageResolution(liveSink: sink, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
      }
      guard outcome == "pending", !isClosed, !bufferOverflowed else {
        return MessageResolution(liveSink: nil, shouldContinue: false, taskToCancel: nil, sessionToInvalidate: nil)
      }
      let entry: EarlyBufferedMessage
      let byteCount: Int
      switch message {
      case .string(let text):
        entry = EarlyBufferedMessage(type: "text", data: text)
        byteCount = text.utf8.count
      case .data(let data):
        entry = EarlyBufferedMessage(type: "binary", data: data.base64EncodedString())
        byteCount = data.count
      @unknown default:
        return MessageResolution(liveSink: nil, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
      }
      if bufferedMessages.count >= Self.maxBufferedFrames || bufferedBytes + byteCount > Self.maxBufferedBytes {
        // task.receive already consumed this frame; drop the whole early socket rather than
        // handing JS a truncated stream that would corrupt frame-part reassembly.
        bufferOverflowed = true
        outcome = "overflow"
        let (existingTask, existingSession) = clearResourcesLocked()
        return MessageResolution(
          liveSink: nil,
          shouldContinue: false,
          taskToCancel: existingTask,
          sessionToInvalidate: existingSession
        )
      }
      bufferedMessages.append(entry)
      bufferedBytes += byteCount
      return MessageResolution(liveSink: nil, shouldContinue: true, taskToCancel: nil, sessionToInvalidate: nil)
    }
    if let liveSink = resolution.liveSink {
      liveSink(.message(message))
    }
    resolution.taskToCancel?.cancel(with: .goingAway, reason: nil)
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    return resolution.shouldContinue
  }

  private func handleReceiveFailure(_ error: Error, task failedTask: URLSessionWebSocketTask) {
    let resolution = withLock { () -> ReceiveFailureResolution in
      if let sink {
        return ReceiveFailureResolution(liveSink: sink, taskToCancel: nil, sessionToInvalidate: session)
      }
      guard outcome == "pending" else {
        return ReceiveFailureResolution(liveSink: nil, taskToCancel: nil, sessionToInvalidate: session)
      }
      if !isOpen {
        let status = (failedTask.response as? HTTPURLResponse)?.statusCode
        outcome = status != nil && status != 101 ? "refused" : "closed"
        let (existingTask, existingSession) = clearResourcesLocked()
        return ReceiveFailureResolution(
          liveSink: nil,
          taskToCancel: existingTask ?? failedTask,
          sessionToInvalidate: existingSession
        )
      }
      isClosed = true
      if closeCode == nil {
        closeCode = 1006
        closeReason = ""
      }
      let existingTask = task ?? failedTask
      let existingSession = session
      task = nil
      session = nil
      bootstrapFrames = []
      return ReceiveFailureResolution(liveSink: nil, taskToCancel: existingTask, sessionToInvalidate: existingSession)
    }
    if let liveSink = resolution.liveSink {
      liveSink(.receiveFailed(failedTask, error))
      resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    } else {
      resolution.taskToCancel?.cancel()
      resolution.sessionToInvalidate?.finishTasksAndInvalidate()
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    let liveSink = withLock { () -> ((T3EarlySocketEvent) -> Void)? in
      openedAt = ProcessInfo.processInfo.systemUptime
      isOpen = true
      if let sink {
        return sink
      }
      guard outcome == "pending", !isClosed, !bufferOverflowed else { return nil }
      // Enqueue pipelined bootstrap frames while holding the lock so claim() sees the exact
      // payloads and any post-claim JS send() cannot overtake them.
      let frames = bootstrapFrames
      bootstrapFrames = []
      for frame in frames {
        sentBootstrapFramePayloads.append(frame)
        webSocketTask.send(.string(frame)) { [weak self] error in
          if let error {
            self?.handleReceiveFailure(error, task: webSocketTask)
          }
        }
      }
      sentBootstrapFrames = sentBootstrapFramePayloads.count
      return nil
    }
    liveSink?(.open)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let resolution = withLock { () -> TerminationResolution in
      if let sink {
        return TerminationResolution(liveSink: sink, sessionToInvalidate: self.session)
      }
      guard outcome == "pending" else {
        return TerminationResolution(liveSink: nil, sessionToInvalidate: self.session)
      }
      isClosed = true
      self.closeCode = closeCode.rawValue
      self.closeReason = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      let existingSession = self.session
      self.session = nil
      self.task = nil
      self.bootstrapFrames = []
      return TerminationResolution(liveSink: nil, sessionToInvalidate: existingSession)
    }
    resolution.liveSink?(.closed(closeCode, reason))
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let resolution = withLock { () -> TerminationResolution in
      let existingSession = self.session ?? session
      if let sink {
        self.session = nil
        self.task = nil
        self.sink = nil
        self.authorization = ""
        self.bootstrapFrames = []
        return TerminationResolution(liveSink: sink, sessionToInvalidate: existingSession)
      }
      if outcome == "pending" {
        if !isOpen {
          let status = (task.response as? HTTPURLResponse)?.statusCode
          outcome = status != nil && status != 101 ? "refused" : "closed"
          _ = clearResourcesLocked()
        } else {
          isClosed = true
          if closeCode == nil {
            closeCode = error == nil ? 1005 : 1006
            closeReason = ""
          }
          self.session = nil
          self.task = nil
          self.bootstrapFrames = []
        }
      } else {
        _ = clearResourcesLocked()
      }
      return TerminationResolution(liveSink: nil, sessionToInvalidate: existingSession)
    }
    resolution.liveSink?(.completed(task, error))
    resolution.sessionToInvalidate?.finishTasksAndInvalidate()
  }

  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    withLock {
      if self.session === session {
        self.session = nil
        self.task = nil
        self.sink = nil
        self.bootstrapFrames = []
        if outcome != "pending" {
          self.authorization = ""
          self.sentBootstrapFramePayloads = []
        }
      }
    }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
