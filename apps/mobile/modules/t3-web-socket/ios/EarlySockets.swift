import CryptoKit
import ExpoModulesCore
import Security
import T3NativeControls
import UIKit

struct EarlySocketTarget {
  let url: URL
  let accessToken: String
}

/// Picks the sockets to open before JavaScript runs. The URLs are hints without a credential: the
/// token comes from the connection catalog.
enum EarlySocketPlan {
  /// JavaScript renews a token 60 s before it expires, so one older than this would not be adopted.
  private static let minTokenLifeMs = 90_000.0

  /// `accountId` is the saved T3 Connect account, blank from the moment it signs out.
  static func targets(
    urls: [String], catalog: [String: Any], accountId: String?, nowMs: Double
  ) -> [EarlySocketTarget] {
    let profiles = objects(catalog, "profiles").filter { $0["_tag"] as? String == "BearerConnectionProfile" }
    return urls.compactMap { text in
      // Only TLS proves which machine answers. A LAN address can be another one's by now.
      guard let origin = tlsOrigin(text), let url = URL(string: text) else { return nil }
      for profile in profiles where tlsOrigin(profile["wsBaseUrl"] as? String ?? "") == origin {
        if let token = token(catalog, profile, accountId ?? "", nowMs) { return EarlySocketTarget(url: url, accessToken: token) }
      }
      return nil
    }
  }

  /// The profile's token, if its machine is on and connected over this route last.
  private static func token(
    _ catalog: [String: Any], _ profile: [String: Any], _ accountId: String, _ nowMs: Double
  ) -> String? {
    guard let environmentId = profile["environmentId"] as? String,
      let routeId = profile["connectionId"] as? String,
      !(catalog["disabledEnvironmentIds"] as? [String] ?? []).contains(environmentId),
      objects(catalog, "lastConnectedRoutes").contains(where: {
        $0["environmentId"] as? String == environmentId && $0["routeId"] as? String == routeId
      })
    else { return nil }
    // The catalog drops an account's tokens only some time after the account itself is gone.
    let credential: [String: Any]?
    if profile["authorization"] as? String == "t3-connect" {
      credential = objects(catalog, "remoteDpopTokens").first {
        $0["environmentId"] as? String == environmentId
          && !accountId.isEmpty && $0["accountId"] as? String == accountId
      }
    } else {
      let id = credentialId(routeId)
      // A learned route does not say how the pairing it borrows from was made, or that it is gone.
      guard let owner = objects(catalog, "profiles").first(where: { $0["connectionId"] as? String == id }),
        // The pairing names no account, so a switch is covered by clearing the saved URLs.
        owner["pairedOver"] as? String != "t3-connect" || !accountId.isEmpty
      else { return nil }
      credential = objects(catalog, "credentials")
        .first { $0["connectionId"] as? String == id }
        .flatMap { $0["credential"] as? [String: Any] }
        .flatMap { $0["_tag"] as? String == "DpopConnectionCredential" ? $0 : nil }
    }
    guard let credential, let expiresAt = credential["expiresAtEpochMs"] as? Double,
      expiresAt - nowMs >= minTokenLifeMs,
      let token = credential["accessToken"] as? String, !token.isEmpty
    else { return nil }
    return token
  }

  /// `credentialConnectionId` of client-runtime: a learned route borrows a paired route's token.
  private static func credentialId(_ routeId: String) -> String {
    guard routeId.hasPrefix("learned:"), let at = routeId.firstIndex(of: "@") else { return routeId }
    return String(routeId[routeId.index(after: at)...])
  }

  static func tlsOrigin(_ url: String) -> String? {
    guard let parts = URLComponents(string: url), parts.scheme?.lowercased() == "wss",
      let host = parts.host, !host.isEmpty, parts.user == nil
    else { return nil }
    return "\(host.lowercased()):\(parts.port ?? 443)"
  }

  /// The RFC 9449 proof that `DpopProof.createProof` of client-runtime makes for the upgrade.
  static func proof(key: [String: Any], target: EarlySocketTarget, nowMs: Double, id: String) throws -> String {
    guard var url = URLComponents(url: target.url, resolvingAgainstBaseURL: false),
      let scalar = (key["d"] as? String).flatMap(decode)
    else { throw CocoaError(.coderInvalidValue) }
    url.scheme = "https"
    url.query = nil
    url.fragment = nil
    let jwk = key.filter { ["kty", "crv", "x", "y"].contains($0.key) }
    let header: [String: Any] = ["typ": "dpop+jwt", "alg": "ES256", "jwk": jwk]
    let payload: [String: Any] = [
      "htm": "GET",
      "htu": url.string ?? "",
      "jti": id,
      "iat": Int(nowMs / 1_000),
      "ath": encode(Data(SHA256.hash(data: Data(target.accessToken.utf8)))),
    ]
    let input = try [header, payload].map { try encode(JSONSerialization.data(withJSONObject: $0)) }.joined(separator: ".")
    return try "\(input).\(encode(T3DpopKeys.sign(privateKey: scalar, signingInput: Data(input.utf8))))"
  }

  private static func encode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func decode(_ text: String) -> Data? {
    let base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    return Data(base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4))
  }

  private static func objects(_ document: [String: Any], _ name: String) -> [[String: Any]] {
    document[name] as? [[String: Any]] ?? []
  }
}

/// Opens last launch's sockets while JavaScript still loads.
/// `lock` guards all of its state.
final class EarlySockets: @unchecked Sendable {
  struct Waiting: Sendable {
    let url: URL
    let authorization: String
    let task: URLSessionWebSocketTask
    let delegate: SessionDelegate
    let since: ContinuousClock.Instant
  }

  static let shared = EarlySockets()
  private static let adoptWithin = Duration.seconds(8)
  private static let defaultsKey = "t3.early-sockets"
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let accountKey = "t3code.cloud.relay-account"
  private static let proofKey = "t3code.cloud.dpop-proof-key"

  private let lock = NSLock()
  private var waiting: [Waiting] = []
  private var wanted = false

  /// Keeps the latest URL for each host.
  static func remember(_ url: String) {
    guard let origin = EarlySocketPlan.tlsOrigin(url) else { return }
    var urls = UserDefaults.standard.dictionary(forKey: defaultsKey) as? [String: String] ?? [:]
    guard urls[origin] != url else { return }
    urls[origin] = url
    UserDefaults.standard.set(urls, forKey: defaultsKey)
  }

  /// For an account that leaves.
  static func clear() {
    UserDefaults.standard.removeObject(forKey: defaultsKey)
    shared.stop()
  }

  /// Also for a dial that is still reading its credentials.
  func stop() {
    lock.withLock { wanted = false }
    closeWaiting()
  }

  func start() {
    lock.withLock { wanted = true }
    let urls = UserDefaults.standard.dictionary(forKey: Self.defaultsKey) as? [String: String] ?? [:]
    guard !urls.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      // An unreadable store or key leaves the connect to JavaScript, which reports it.
      guard let catalog = readJSON(Self.catalogKey) else { return }
      let accountId = readSecureStore(Self.accountKey).flatMap { String(data: $0, encoding: .utf8) }
      let nowMs = Date().timeIntervalSince1970 * 1_000
      let targets = EarlySocketPlan.targets(
        urls: Array(urls.values), catalog: catalog, accountId: accountId, nowMs: nowMs
      )
      guard !targets.isEmpty, let key = readJSON(Self.proofKey) else { return }
      for target in targets {
        guard let proof = try? EarlySocketPlan.proof(
          key: key, target: target, nowMs: nowMs, id: UUID().uuidString.lowercased()
        ) else { continue }
        self.open(target, proof: proof)
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(8)) { self.closeWaiting() }
    }
  }

  private func open(_ target: EarlySocketTarget, proof: String) {
    let authorization = "DPoP \(target.accessToken)"
    let (task, delegate) = makeSocketTask(
      url: target.url, protocols: [], headers: ["authorization": authorization, "dpop": proof], module: nil
    )
    let waits = lock.withLock { () -> Bool in
      guard wanted else { return false }
      waiting.append(Waiting(
        url: target.url, authorization: authorization, task: task, delegate: delegate, since: .now
      ))
      return true
    }
    if waits { task.resume() } else { task.cancel() }
  }

  /// The socket that `url` and `authorization` would open again, if it is still good.
  func adopt(url: URL, authorization: String) -> Waiting? {
    let match = lock.withLock { () -> Waiting? in
      guard let index = waiting.firstIndex(where: { $0.url == url && $0.authorization == authorization })
      else { return nil }
      return waiting.remove(at: index)
    }
    guard let match else { return nil }
    // The phone can sleep through the timer. An ended socket leaves JavaScript to dial as it would have.
    guard match.task.state == .running, match.task.closeCode == .invalid,
      ContinuousClock.now - match.since <= Self.adoptWithin
    else {
      match.task.cancel(with: .normalClosure, reason: nil)
      return nil
    }
    return match
  }

  private func closeWaiting() {
    let unused = lock.withLock { () -> [Waiting] in
      defer { waiting = [] }
      return waiting
    }
    for entry in unused { entry.task.cancel(with: .normalClosure, reason: nil) }
  }
}

/// Reads what expo-secure-store saved with its default options, which needs JavaScript otherwise.
private func readSecureStore(_ key: String) -> Data? {
  let query: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: "app:no-auth",
    kSecAttrAccount: Data(key.utf8),
    kSecMatchLimit: kSecMatchLimitOne,
    kSecReturnData: true,
  ]
  var item: CFTypeRef?
  guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
  return item as? Data
}

private func readJSON(_ key: String) -> [String: Any]? {
  readSecureStore(key).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
}

public final class EarlySocketsSubscriber: ExpoAppDelegateSubscriber {
  private var started = false

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(sceneWillEnterForeground(_:)),
      name: UIScene.willEnterForegroundNotification, object: nil
    )
    center.addObserver(
      self, selector: #selector(sceneDidEnterBackground(_:)),
      name: UIScene.didEnterBackgroundNotification, object: nil
    )
    return true
  }

  /// A push or a background task launches the app too, and can connect a scene, but needs no socket.
  @objc private func sceneWillEnterForeground(_ notification: Notification) {
    guard !started else { return }
    started = true
    EarlySockets.shared.start()
  }

  @objc private func sceneDidEnterBackground(_ notification: Notification) {
    EarlySockets.shared.stop()
  }
}
