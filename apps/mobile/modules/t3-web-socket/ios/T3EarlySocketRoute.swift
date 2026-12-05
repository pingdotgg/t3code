import Foundation

/// Normalized endpoint identity so claim matching compares full socket target components.
struct SocketTarget: Equatable {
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

  /// Same scheme, host, port and path. The query only carries per-connection client parameters.
  func hasSameAddress(as other: SocketTarget) -> Bool {
    scheme == other.scheme && host == other.host && port == other.port && path == other.path
  }
}

/// What JS saved for this socket. Secrets stay in the Keychain catalog that `credential` names.
struct LaunchHint: Codable {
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
struct Catalog: Decodable {
  struct Target: Decodable {
    let tag: String?
    let environmentId: String
    let connectionId: String?

    enum CodingKeys: String, CodingKey {
      case tag = "_tag"
      case environmentId
      case connectionId
    }
  }

  struct Profile: Decodable {
    let connectionId: String
    let environmentId: String
    let wsBaseUrl: String?
    let authorization: String?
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

  struct RelayEndpoint: Decodable {
    let wsBaseUrl: String
  }

  struct RelayToken: Decodable {
    let environmentId: String
    let accountId: String?
    let accessToken: String
    let expiresAtEpochMs: Double
    let dpopThumbprint: String?
    let endpoint: RelayEndpoint?
  }

  let targets: [Target]
  let profiles: [Profile]?
  let credentials: [StoredCredential]
  let remoteDpopTokens: [RelayToken]
  let disabledEnvironmentIds: [String]?
}

/// Whether a launch hint still names a route JS would dial with the same credential. The hint
/// outlives the session that wrote it, so a route removed or moved to another host since then
/// must not receive the token: JS dials as usual and writes a fresh hint.
enum T3EarlySocketRoute {
  static func isSavedRoute(_ hint: LaunchHint, in catalog: Catalog) -> Bool {
    guard let dialed = SocketTarget(urlString: hint.url) else { return false }
    return savedSocketTargets(for: hint, in: catalog).contains { $0.hasSameAddress(as: dialed) }
  }

  /// The socket addresses of the environment's saved routes that use the hint's credential.
  private static func savedSocketTargets(for hint: LaunchHint, in catalog: Catalog) -> [SocketTarget] {
    let environmentId = hint.environmentId
    guard !(catalog.disabledEnvironmentIds ?? []).contains(environmentId) else { return [] }
    let routeProfiles = (catalog.profiles ?? []).filter { profile in
      profile.environmentId == environmentId
        && catalog.targets.contains {
          $0.environmentId == environmentId && $0.connectionId == profile.connectionId
        }
    }
    let wsBaseUrls: [String]
    switch hint.credential.store {
    case "credentials":
      // A paired route and the routes learned from it share one stored credential.
      wsBaseUrls = routeProfiles
        .filter {
          $0.authorization != "t3-connect"
            && credentialConnectionId($0.connectionId) == hint.credential.key
        }
        .compactMap(\.wsBaseUrl)
    case "remoteDpopTokens":
      guard hint.credential.key == environmentId else { return [] }
      // The relay route dials the endpoint saved with its token; learned T3 Connect routes
      // dial their own address with that same token.
      let hasRelayRoute = catalog.targets.contains {
        $0.environmentId == environmentId && $0.tag == "RelayConnectionTarget"
      }
      let relayEndpoint = hasRelayRoute
        ? catalog.remoteDpopTokens.first { $0.environmentId == environmentId }?.endpoint?.wsBaseUrl
        : nil
      wsBaseUrls = [relayEndpoint].compactMap { $0 }
        + routeProfiles.filter { $0.authorization == "t3-connect" }.compactMap(\.wsBaseUrl)
    default:
      return []
    }
    return wsBaseUrls.compactMap(rpcSocketTarget)
  }

  /// Mirrors `credentialConnectionId` in client-runtime's `connection/routes.ts`.
  private static func credentialConnectionId(_ connectionId: String) -> String {
    guard connectionId.hasPrefix("learned:"), let at = connectionId.firstIndex(of: "@") else {
      return connectionId
    }
    return String(connectionId[connectionId.index(after: at)...])
  }

  /// Mirrors `rpcSocketUrl` in client-runtime's `authorization/remote.ts`: a bare base dials `/ws`.
  private static func rpcSocketTarget(wsBaseUrl: String) -> SocketTarget? {
    guard var components = URLComponents(string: wsBaseUrl) else { return nil }
    if components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/" {
      components.percentEncodedPath = "/ws"
    }
    return components.string.flatMap(SocketTarget.init(urlString:))
  }
}
