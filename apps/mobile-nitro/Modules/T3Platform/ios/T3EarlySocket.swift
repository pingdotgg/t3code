internal import CryptoKit
internal import Foundation
internal import Security
internal import os

/// A socket opened at launch, before JavaScript loads. It sends the saved first requests when
/// it opens and holds the replies until `HybridT3WebSocket` takes it over. Unclaimed, it closes
/// after `ttl`, and JavaScript dials as usual.
final class T3EarlyWebSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  struct Claim {
    let opened: Bool
    let sentFrames: [String]
  }

  static let maxBufferedFrames = 512
  static let maxBufferedBytes = 4 * 1024 * 1024
  private static let launchLog = OSLog(subsystem: "com.t3tools.nitrotrial", category: .pointsOfInterest)

  let task: URLSessionWebSocketTask
  let target: SocketTarget
  let authorization: String
  /// A hinted socket uses the URL JavaScript dialed, so the parameters it sent must match too.
  let matchesQuery: Bool

  private let lock = NSLock()
  private var frames: [String]
  private var sentFrames: [String] = []
  private var buffered: [URLSessionWebSocketTask.Message] = []
  private var bufferedBytes = 0
  private var isOpened = false
  private var isFinished = false
  private var isClaimed = false
  private weak var owner: HybridT3WebSocket?
  private var timeout: DispatchWorkItem?

  init(
    request: URLRequest, target: SocketTarget, authorization: String, matchesQuery: Bool,
    frames: [String], ttl: TimeInterval
  ) {
    self.target = target
    self.authorization = authorization
    self.matchesQuery = matchesQuery
    self.frames = frames
    self.task = T3StartupNetwork.session.webSocketTask(with: request)
    super.init()
    task.maximumMessageSize = 16 * 1024 * 1024
    task.delegate = self
    let timeout = DispatchWorkItem { [weak self] in self?.expire() }
    self.timeout = timeout
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + ttl, execute: timeout)
    Self.mark("Native WebSocket preconnect started")
    task.resume()
    receiveNext()
  }

  /// Hands the socket to `owner`, or nil when it already ended. The replies held so far reach
  /// the owner before any later one.
  func claim(owner: HybridT3WebSocket) -> Claim? {
    lock.withLock {
      guard !isClaimed, !isFinished else { return nil }
      isClaimed = true
      self.owner = owner
      timeout?.cancel()
      timeout = nil
      owner.adoptEarly(opened: isOpened, messages: buffered)
      buffered = []
      bufferedBytes = 0
      // JavaScript often claims before the socket opens. The requests still go out the moment
      // it does, ahead of anything JavaScript sends, so they count as sent either way.
      return Claim(opened: isOpened, sentFrames: sentFrames + frames)
    }
  }

  private static func mark(_ phase: String) {
    os_signpost(.event, log: launchLog, name: "Startup phase", "%{public}@", phase)
  }

  private func expire() {
    let expired = lock.withLock { () -> Bool in
      guard !isClaimed, !isFinished else { return false }
      isFinished = true
      buffered = []
      return true
    }
    if expired { task.cancel(with: .goingAway, reason: nil) }
  }

  private func receiveNext() {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        if self.didReceive(message) { self.receiveNext() }
      case .failure(let error):
        self.finish(error: error)
      }
    }
  }

  private func didReceive(_ message: URLSessionWebSocketTask.Message) -> Bool {
    let (owner, overflowed) = lock.withLock { () -> (HybridT3WebSocket?, Bool) in
      if isFinished { return (nil, false) }
      if isClaimed { return (self.owner, false) }
      let bytes: Int
      switch message {
      case .string(let text): bytes = text.utf8.count
      case .data(let data): bytes = data.count
      @unknown default: bytes = 0
      }
      if buffered.count >= Self.maxBufferedFrames || bufferedBytes + bytes > Self.maxBufferedBytes {
        // The frame is already consumed. A stream with a hole in it is worse than no socket.
        isFinished = true
        buffered = []
        return (nil, true)
      }
      buffered.append(message)
      bufferedBytes += bytes
      return (nil, false)
    }
    if overflowed {
      task.cancel(with: .goingAway, reason: nil)
      return false
    }
    owner?.didReceive(message)
    return lock.withLock { !isFinished }
  }

  private func finish(error: Error?) {
    let owner = lock.withLock { () -> HybridT3WebSocket? in
      guard !isFinished else { return nil }
      isFinished = true
      buffered = []
      timeout?.cancel()
      timeout = nil
      return self.owner
    }
    owner?.earlyDidFinish(error: error)
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    Self.mark("Native WebSocket preconnect opened")
    let owner = lock.withLock { () -> HybridT3WebSocket? in
      guard !isFinished, !isOpened else { return nil }
      isOpened = true
      // Under the lock, so a claim sees exactly the requests that went out.
      for frame in frames {
        sentFrames.append(frame)
        webSocketTask.send(.string(frame)) { [weak self] error in
          if let error { self?.finish(error: error) }
        }
      }
      frames = []
      return self.owner
    }
    owner?.didOpen()
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    finish(error: nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    finish(error: error)
  }
}

/// What JavaScript saved for the next launch: `Caches/t3code/launch-state.json`.
enum T3LaunchHints {
  private struct File: Decodable {
    struct Environment: Decodable {
      let hint: LaunchHint?
    }
    let version: Int
    let environments: [String: Environment]
  }

  private static let maxBootstrapFrames = 8
  private static let maxBootstrapFrameBytes = 64 * 1024

  static func read() -> [LaunchHint] {
    guard
      let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
      let data = try? Data(contentsOf: caches.appendingPathComponent("t3code/launch-state.json")),
      let file = try? JSONDecoder().decode(File.self, from: data),
      file.version == 1
    else { return [] }
    return file.environments.compactMap { environmentId, environment in
      guard let hint = environment.hint, hint.environmentId == environmentId else { return nil }
      return hint
    }
  }

  /// The saved requests that are well-formed RPC requests, within the size the socket may send.
  static func bootstrapFrames(_ hint: LaunchHint) -> [String] {
    var valid: [String] = []
    for frame in hint.bootstrapFrames ?? [] {
      guard valid.count < maxBootstrapFrames else { break }
      let data = Data(frame.utf8)
      guard
        data.count <= maxBootstrapFrameBytes,
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        object["_tag"] as? String == "Request",
        let id = object["id"] as? String, !id.isEmpty,
        let tag = object["tag"] as? String, !tag.isEmpty
      else { continue }
      valid.append(frame)
    }
    return valid
  }
}

/// The upgrade headers for a hint, from the credential the Keychain catalog holds for it.
enum T3EarlyCredential {
  private static let keychainService = "com.t3tools.nitrotrial.secure-store"
  private static let dpopKeyKey = "t3code.cloud.dpop-proof-key"
  private static let relayAccountKey = "t3code.cloud.relay-account"

  private struct SigningKey {
    let jwk: PrivateJwk
    let key: P256.Signing.PrivateKey
    /// The RFC 7638 thumbprint a relay token is bound to.
    let thumbprint: String
  }

  private struct PrivateJwk: Decodable {
    let kty: String
    let crv: String
    let x: String
    let y: String
    let d: String
  }

  /// Whether a key-bound token may go to this address before the descriptor is read: TLS proves
  /// who answers, and loopback cannot move.
  static func opensBeforeDescriptor(_ hint: LaunchHint) -> Bool {
    guard hint.scheme == "DPoP", let url = URL(string: hint.url),
      let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty
    else { return false }
    return scheme == "wss" || (scheme == "ws" && isLoopback(host))
  }

  static func headers(for hint: LaunchHint, in catalog: Catalog) -> [String: String]? {
    guard let url = URL(string: hint.url) else { return nil }
    switch (hint.credential.store, hint.scheme) {
    case ("credentials", "Bearer"):
      guard let token = secret(hint, in: catalog)?.token, !token.isEmpty else { return nil }
      return ["authorization": "Bearer \(token)"]
    case ("credentials", "DPoP"):
      guard let secret = secret(hint, in: catalog), let token = secret.accessToken,
        let key = signingKey()
      else { return nil }
      return dpopHeaders(url: url, token: token, expiresAt: secret.expiresAtEpochMs, key: key)
    case ("remoteDpopTokens", "DPoP"):
      // A relay token belongs to an account and a key. JavaScript restores the saved account
      // before Clerk loads, so the socket is only useful, and only allowed, for that account.
      guard
        let key = signingKey(),
        let accountData = readKeychain(relayAccountKey).data,
        let account = String(data: accountData, encoding: .utf8), !account.isEmpty,
        let stored = catalog.remoteDpopTokens.first(where: {
          $0.environmentId == hint.credential.key
        }),
        stored.accountId == account,
        stored.dpopThumbprint == key.thumbprint
      else { return nil }
      return dpopHeaders(
        url: url, token: stored.accessToken, expiresAt: stored.expiresAtEpochMs, key: key)
    default:
      return nil
    }
  }

  private static func secret(_ hint: LaunchHint, in catalog: Catalog) -> Catalog.Secret? {
    catalog.credentials.first { $0.connectionId == hint.credential.key }?.credential
  }

  private static func dpopHeaders(
    url: URL, token: String, expiresAt: Double?, key: SigningKey
  ) -> [String: String]? {
    // JavaScript renews a token this close to expiry before it connects.
    if let expiresAt, expiresAt < (Date().timeIntervalSince1970 + 60) * 1000 { return nil }
    guard !token.isEmpty, let proof = dpopProof(url: url, accessToken: token, key: key) else {
      return nil
    }
    return ["authorization": "DPoP \(token)", "dpop": proof]
  }

  static func readKeychain(_ key: String) -> (found: Bool, data: Data?) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: key,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecSuccess, let data = result as? Data { return (true, data) }
    // A locked device refuses the read, which is not the same as an absent item.
    return (status == errSecItemNotFound, nil)
  }

  private static func isLoopback(_ rawHost: String) -> Bool {
    var host = rawHost.lowercased()
    if host.hasPrefix("["), host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
    while host.hasSuffix(".") { host.removeLast() }
    if host == "localhost" || host == "::1" { return true }
    let octets = host.split(separator: ".", omittingEmptySubsequences: false).map { part -> Int? in
      part.isEmpty || !part.allSatisfy { $0.isASCII && $0.isNumber } ? nil : Int(part)
    }
    return octets.count == 4 && octets.allSatisfy { $0.map { (0...255).contains($0) } ?? false }
      && octets[0] == 127
  }

  private static func signingKey() -> SigningKey? {
    guard
      let keyJson = readKeychain(dpopKeyKey).data,
      let jwk = try? JSONDecoder().decode(PrivateJwk.self, from: keyJson),
      jwk.kty == "EC", jwk.crv == "P-256",
      let d = base64UrlDecode(jwk.d), let x = base64UrlDecode(jwk.x), let y = base64UrlDecode(jwk.y),
      let key = try? P256.Signing.PrivateKey(rawRepresentation: d),
      key.publicKey.x963Representation == Data([0x04]) + x + y
    else { return nil }
    let canonical = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"\(jwk.x)\",\"y\":\"\(jwk.y)\"}"
    return SigningKey(
      jwk: jwk, key: key,
      thumbprint: base64UrlEncode(Data(SHA256.hash(data: Data(canonical.utf8)))))
  }

  /// The RFC 9449 proof JavaScript mints for an upgrade: GET, the request URL as htu, ath of
  /// the token.
  private static func dpopProof(url: URL, accessToken: String, key signingKey: SigningKey) -> String? {
    let jwk = signingKey.jwk
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return nil
    }
    let secure = components.scheme?.lowercased() == "wss"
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
      let headerData = try? JSONSerialization.data(
        withJSONObject: header, options: [.withoutEscapingSlashes]),
      let payloadData = try? JSONSerialization.data(
        withJSONObject: payload, options: [.withoutEscapingSlashes])
    else { return nil }
    let signingInput = "\(base64UrlEncode(headerData)).\(base64UrlEncode(payloadData))"
    guard let signature = try? signingKey.key.signature(for: Data(signingInput.utf8)) else {
      return nil
    }
    return "\(signingInput).\(base64UrlEncode(signature.rawRepresentation))"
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
}
