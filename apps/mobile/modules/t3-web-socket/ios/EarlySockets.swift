import CryptoKit
import ExpoModulesCore
import Security
import T3NativeControls
import UIKit

struct EarlySocketTarget: Equatable {
  let url: URL
  let accessToken: String
}

/// Picks the sockets to open before JavaScript runs. The URLs are hints without a credential: the
/// token comes from the connection catalog, so a sign-out or a removed machine needs no clean-up here.
enum EarlySocketPlan {
  /// JavaScript renews a token 60 s before it expires, so one older than this would not be adopted.
  private static let minTokenLifeMs = 90_000.0

  static func targets(urls: [String], catalog: [String: Any], nowMs: Double) -> [EarlySocketTarget] {
    let profiles = objects(catalog, "profiles").filter { $0["_tag"] as? String == "BearerConnectionProfile" }
    return urls.compactMap { text in
      // Only TLS proves which machine answers. A LAN address can be another one's by now.
      guard let origin = tlsOrigin(text), let url = URL(string: text) else { return nil }
      for profile in profiles where tlsOrigin(profile["wsBaseUrl"] as? String ?? "") == origin {
        if let token = token(catalog, profile, nowMs) { return EarlySocketTarget(url: url, accessToken: token) }
      }
      return nil
    }
  }

  /// The profile's token, if its machine is on and connected over this route last.
  private static func token(_ catalog: [String: Any], _ profile: [String: Any], _ nowMs: Double) -> String? {
    guard let environmentId = profile["environmentId"] as? String,
      let routeId = profile["connectionId"] as? String,
      !(catalog["disabledEnvironmentIds"] as? [String] ?? []).contains(environmentId),
      objects(catalog, "lastConnectedRoutes").contains(where: {
        $0["environmentId"] as? String == environmentId && $0["routeId"] as? String == routeId
      })
    else { return nil }
    let credential: [String: Any]?
    if profile["authorization"] as? String == "t3-connect" {
      credential = objects(catalog, "remoteDpopTokens").first { $0["environmentId"] as? String == environmentId }
    } else {
      credential = objects(catalog, "credentials")
        .first { $0["connectionId"] as? String == credentialId(routeId) }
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
final class EarlySockets {
  struct Waiting {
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
  private static let proofKey = "t3code.cloud.dpop-proof-key"

  private let lock = NSLock()
  private var waiting: [Waiting] = []

  /// Keeps the latest URL for each host.
  static func remember(_ url: String) {
    guard let origin = EarlySocketPlan.tlsOrigin(url) else { return }
    var urls = UserDefaults.standard.dictionary(forKey: defaultsKey) as? [String: String] ?? [:]
    guard urls[origin] != url else { return }
    urls[origin] = url
    UserDefaults.standard.set(urls, forKey: defaultsKey)
  }

  func start() {
    let urls = UserDefaults.standard.dictionary(forKey: Self.defaultsKey) as? [String: String] ?? [:]
    guard !urls.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      // An unreadable store or key leaves the connect to JavaScript, which reports it.
      guard let catalog = readSecureStore(Self.catalogKey) else { return }
      let nowMs = Date().timeIntervalSince1970 * 1_000
      let targets = EarlySocketPlan.targets(urls: Array(urls.values), catalog: catalog, nowMs: nowMs)
      guard !targets.isEmpty, let key = readSecureStore(Self.proofKey) else { return }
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
    lock.withLock {
      waiting.append(Waiting(
        url: target.url, authorization: authorization, task: task, delegate: delegate, since: .now
      ))
    }
    task.resume()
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

/// Reads JSON that expo-secure-store saved with its default options, which needs JavaScript otherwise.
private func readSecureStore(_ key: String) -> [String: Any]? {
  let query: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: "app:no-auth",
    kSecAttrAccount: Data(key.utf8),
    kSecMatchLimit: kSecMatchLimitOne,
    kSecReturnData: true,
  ]
  var item: CFTypeRef?
  guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data
  else { return nil }
  return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

public final class EarlySocketsSubscriber: ExpoAppDelegateSubscriber {
  private var observer: NSObjectProtocol?

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // A push or a background task launches the app too, and needs no socket. Only a launch the
    // user sees connects a scene, right after this.
    observer = NotificationCenter.default.addObserver(
      forName: UIScene.willConnectNotification, object: nil, queue: nil
    ) { [weak self] _ in
      guard let self, let observer = self.observer else { return }
      NotificationCenter.default.removeObserver(observer)
      self.observer = nil
      EarlySockets.shared.start()
    }
    return true
  }
}
