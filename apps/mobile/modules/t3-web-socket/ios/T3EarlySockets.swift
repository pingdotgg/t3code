import CryptoKit
import Foundation
import Security

/// Opens the sockets the last launch dialed while JS still loads. JS connects as usual, and a
/// dial with the same URL and token adopts the socket already open. Each is one attempt that sends
/// nothing: on any failure or mismatch JS dials for itself.
final class T3EarlySockets {
  static let shared = T3EarlySockets()

  private static let urlsKey = "t3.earlySockets.urls"
  private static let maxUrls = 4
  private static let claimWindow: TimeInterval = 10

  private struct Pending {
    let url: String
    let environmentId: String
    let authorization: String
    let task: URLSessionWebSocketTask
  }

  private let lock = NSLock()
  private var startedAt: TimeInterval?
  private var saved: [URL] = []
  private var dialed: [String] = []
  private var pending: [Pending] = []

  /// The descriptors to fetch before the last launch's sockets can open.
  func start() -> [String] {
    lock.withLock {
      guard startedAt == nil else { return [] }
      startedAt = T3StartupPrefetch.now
      saved = (UserDefaults.standard.stringArray(forKey: Self.urlsKey) ?? []).compactMap(URL.init(string:))
      // This launch records its own list.
      UserDefaults.standard.removeObject(forKey: Self.urlsKey)
      return saved.compactMap { url in
        var descriptor = URLComponents(url: url, resolvingAgainstBaseURL: false)
        descriptor?.scheme = url.scheme == "wss" ? "https" : "http"
        descriptor?.path = "/.well-known/t3/environment"
        descriptor?.query = nil
        return descriptor?.string
      }
    }
  }

  /// Opens the sockets on a host whose descriptor arrived. As in JS, the token waits for it, so it
  /// never goes to whatever answers at a saved LAN address on another network.
  func hostAnswered(_ descriptorUrl: URL, descriptor: Data) {
    struct Descriptor: Decodable { let environmentId: String }
    guard let descriptor = try? JSONDecoder().decode(Descriptor.self, from: descriptor) else { return }
    let secure = descriptorUrl.scheme == "https"
    for url in lock.withLock({ saved })
    where url.host == descriptorUrl.host && url.port == descriptorUrl.port && (url.scheme == "wss") == secure {
      open(url, environmentId: descriptor.environmentId)
    }
  }

  private func open(_ url: URL, environmentId: String) {
    guard let request = T3SavedConnection.upgradeRequest(url: url, environmentId: environmentId) else { return }
    let task = lock.withLock { () -> URLSessionWebSocketTask? in
      // JS dialed first, or another route to this environment answered first.
      guard !dialed.contains(url.absoluteString), !pending.contains(where: { $0.environmentId == environmentId })
      else { return nil }
      let task = T3SocketSession.shared.makeTask(with: request)
      pending.append(
        Pending(
          url: url.absoluteString,
          environmentId: environmentId,
          authorization: request.value(forHTTPHeaderField: "authorization") ?? "",
          task: task
        ))
      // Before the lock opens: `claim` passes over a task that is not running, and nothing would close it.
      task.resume()
      return task
    }
    guard let task else { return }
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + Self.claimWindow) { [weak self] in
      guard let self else { return }
      let unclaimed = self.lock.withLock { () -> Bool in
        guard let index = self.pending.firstIndex(where: { $0.task === task }) else { return false }
        self.pending.remove(at: index)
        return true
      }
      if unclaimed { task.cancel(with: .goingAway, reason: nil) }
    }
  }

  /// The open or opening socket for this dial, if there is one. Also saves the dial for the next launch.
  func claim(url: URL, headers: [String: String]) -> URLSessionWebSocketTask? {
    guard let authorization = headers.first(where: { $0.key.lowercased() == "authorization" })?.value,
      authorization.hasPrefix("DPoP ")
    else { return nil }
    return lock.withLock {
      let url = url.absoluteString
      // JS runs first only in a background launch, and has connected by the time a scene does.
      let startedAt = self.startedAt ?? T3StartupPrefetch.now
      self.startedAt = startedAt
      if T3StartupPrefetch.now - startedAt < Self.claimWindow, dialed.count < Self.maxUrls, !dialed.contains(url) {
        dialed.append(url)
        UserDefaults.standard.set(dialed, forKey: Self.urlsKey)
      }
      guard let index = pending.firstIndex(where: { $0.url == url && $0.authorization == authorization })
      else { return nil }
      let task = pending.remove(at: index).task
      return task.state == .running && task.closeCode == .invalid ? task : nil
    }
  }
}

/// Reads what JS saved with expo-secure-store, to send the upgrade request JS would send.
private enum T3SavedConnection {
  private static let catalogKey = "t3code.connection-catalog.v1"
  private static let proofKeyKey = "t3code.cloud.dpop-proof-key"

  private struct Catalog: Decodable {
    struct Profile: Decodable {
      let connectionId: String
      let environmentId: String
      let wsBaseUrl: String?
      let authorization: String?
      let network: String?
    }
    struct Credential: Decodable {
      struct Token: Decodable {
        let accessToken: String?
        let expiresAtEpochMs: Double?
      }
      let connectionId: String
      let credential: Token
    }
    let profiles: [Profile]
    let credentials: [Credential]
    let disabledEnvironmentIds: [String]?
  }

  private struct ProofKey: Decodable {
    let x: String
    let y: String
    let d: String
  }

  static func upgradeRequest(url: URL, environmentId: String) -> URLRequest? {
    guard let catalog = read(Catalog.self, key: catalogKey),
      catalog.disabledEnvironmentIds?.contains(environmentId) != true,
      let token = token(in: catalog, url: url, environmentId: environmentId),
      let key = read(ProofKey.self, key: proofKeyKey),
      let proof = proof(url: url, token: token, key: key)
    else { return nil }
    var request = URLRequest(url: url)
    request.setValue("DPoP \(token)", forHTTPHeaderField: "authorization")
    request.setValue(proof, forHTTPHeaderField: "dpop")
    return request
  }

  private static func token(in catalog: Catalog, url: URL, environmentId: String) -> String? {
    for profile in catalog.profiles {
      guard profile.environmentId == environmentId,
        // T3 Connect tokens belong to the signed-in account, which only JS can check.
        profile.authorization == nil,
        let base = profile.wsBaseUrl.flatMap(URL.init(string:)),
        base.scheme == url.scheme, base.host == url.host, base.port == url.port
      else { continue }
      // A learned route ("learned:…@<paired route>") borrows the paired route's token, which JS
      // keeps off some plain-HTTP routes. Leave those to JS.
      let parts = profile.connectionId.split(separator: "@", maxSplits: 1)
      let learned = profile.connectionId.hasPrefix("learned:") && parts.count == 2
      guard !learned || url.scheme == "wss" || profile.network == "tailscale" else { continue }
      let credentialId = learned ? String(parts[1]) : profile.connectionId
      guard let saved = catalog.credentials.first(where: { $0.connectionId == credentialId })?.credential,
        let token = saved.accessToken, let expiresAt = saved.expiresAtEpochMs,
        // JS renews a token this close to its end before it connects.
        expiresAt > (Date().timeIntervalSince1970 + 60) * 1000
      else { continue }
      return token
    }
    return nil
  }

  private static func read<T: Decodable>(_ type: T.Type, key: String) -> T? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "app:no-auth",
      kSecAttrGeneric as String: Data(key.utf8),
      kSecAttrAccount as String: Data(key.utf8),
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecReturnData as String: true,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data
    else { return nil }
    return try? JSONDecoder().decode(type, from: data)
  }

  /// The RFC 9449 proof `dpopProof.ts` in client-runtime signs for the same request.
  private static func proof(url: URL, token: String, key: ProofKey) -> String? {
    guard let scalar = Data(base64Url: key.d),
      let signer = try? P256.Signing.PrivateKey(rawRepresentation: scalar),
      var htu = URLComponents(url: url, resolvingAgainstBaseURL: false)
    else { return nil }
    htu.scheme = url.scheme == "wss" ? "https" : "http"
    htu.query = nil
    htu.fragment = nil
    guard let htuString = htu.string else { return nil }
    let header: [String: Any] = [
      "typ": "dpop+jwt", "alg": "ES256",
      "jwk": ["kty": "EC", "crv": "P-256", "x": key.x, "y": key.y],
    ]
    let payload: [String: Any] = [
      "htm": "GET", "htu": htuString, "jti": UUID().uuidString.lowercased(),
      "iat": Int(Date().timeIntervalSince1970),
      "ath": Data(SHA256.hash(data: Data(token.utf8))).base64Url,
    ]
    guard let headerData = try? JSONSerialization.data(withJSONObject: header),
      let payloadData = try? JSONSerialization.data(withJSONObject: payload)
    else { return nil }
    let input = "\(headerData.base64Url).\(payloadData.base64Url)"
    guard let signature = try? signer.signature(for: Data(input.utf8)) else { return nil }
    return "\(input).\(signature.rawRepresentation.base64Url)"
  }
}

extension Data {
  fileprivate var base64Url: String {
    base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  fileprivate init?(base64Url value: String) {
    let base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    self.init(base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4))
  }
}
