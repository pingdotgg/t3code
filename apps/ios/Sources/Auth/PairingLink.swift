import Foundation
import Network

struct PairingLink {
    let baseURL: URL
    let credential: String

    init(_ text: String) throws {
        var parts = try Self.components(text)
        if let scheme = parts.scheme, scheme == "t3code" || scheme.hasPrefix("t3code-") {
            guard parts.host == "pair", parts.path.isEmpty || parts.path == "/" else {
                throw EnvironmentAuthError.invalidLink
            }
            if let inner = Self.parameter("pairingUrl", in: parts.percentEncodedQuery) {
                parts = try Self.components(inner)
            }
        }

        let token = Self.parameter("token", in: parts.percentEncodedFragment)
            ?? Self.parameter("token", in: parts.percentEncodedQuery)
        guard let token else { throw EnvironmentAuthError.missingCode }
        if let host = Self.parameter("host", in: parts.percentEncodedQuery) {
            parts = try Self.components(host)
        }
        guard let url = parts.url else { throw EnvironmentAuthError.invalidLink }
        baseURL = try Self.origin(url)
        credential = token
    }

    static func address(_ text: String) throws -> URL {
        guard let url = try components(text).url else { throw EnvironmentAuthError.invalidLink }
        return try origin(url)
    }

    static func origin(_ url: URL) throws -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.port.map({ (1...65535).contains($0) }) ?? true else {
            throw EnvironmentAuthError.invalidLink
        }
        switch parts.scheme?.lowercased() {
        case "http", "ws":
            parts.scheme = "http"
            if parts.port == 80 { parts.port = nil }
        case "https", "wss":
            parts.scheme = "https"
            if parts.port == 443 { parts.port = nil }
        default:
            throw EnvironmentAuthError.invalidLink
        }
        parts.host = host.lowercased()
        parts.path = "/"
        parts.query = nil
        parts.fragment = nil
        guard let origin = parts.url else { throw EnvironmentAuthError.invalidLink }
        return origin
    }

    private static func components(_ text: String) throws -> URLComponents {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasScheme = trimmed.contains("://")
        guard !trimmed.isEmpty, var parts = URLComponents(string: hasScheme ? trimmed : "https://" + trimmed) else {
            throw EnvironmentAuthError.invalidLink
        }
        if !hasScheme, let host = parts.host,
           host == "localhost" || IPv4Address(host) != nil || host.hasPrefix("[") {
            parts.scheme = "http"
        }
        return parts
    }

    private static func parameter(_ key: String, in encoded: String?) -> String? {
        guard let encoded else { return nil }
        let parts = URLComponents(string: "?" + encoded.replacingOccurrences(of: "+", with: "%20"))
        let value = parts?.queryItems?.first(where: { $0.name == key })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return value?.isEmpty == true ? nil : value
    }
}
