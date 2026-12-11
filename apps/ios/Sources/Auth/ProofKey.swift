import CryptoKit
import Foundation

private extension Data {
    var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    var digest: String { Data(SHA256.hash(data: self)).base64URL }
}

extension ConnectHostRequest {
    // The host and phone derive this code independently. See packages/shared/src/hostRequest.ts.
    var verificationCode: String? {
        let pem = environmentPublicKey.replacingOccurrences(of: "\\n", with: "\n")
            .replacingOccurrences(of: "-----BEGIN PUBLIC KEY-----", with: "")
            .replacingOccurrences(of: "-----END PUBLIC KEY-----", with: "")
            .filter { !$0.isWhitespace }
        guard let der = Data(base64Encoded: pem), !der.isEmpty, der.digest == hostKeyThumbprint else { return nil }
        let input = "t3-host-request-code-v1:\(requestId):\(hostKeyThumbprint)"
        let digest = SHA256.hash(data: Data(input.utf8))
        let bits = digest.prefix(5).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
        let code = stride(from: 35, through: 0, by: -5).map { alphabet[Int((bits >> $0) & 31)] }
        return String(code.prefix(4)) + "-" + String(code.suffix(4))
    }
}

struct ProofKey {
    private let key: P256.Signing.PrivateKey
    private let header: String
    let thumbprint: String

    init(_ key: P256.Signing.PrivateKey) throws {
        self.key = key
        // X9.63 stores 0x04 followed by the two 32-byte coordinates.
        let point = key.publicKey.x963Representation
        let jwk: JSON = [
            "crv": "P-256", "kty": "EC",
            "x": .string(point[1...32].base64URL),
            "y": .string(point[33...64].base64URL),
        ]
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        thumbprint = try encoder.encode(jwk).digest
        let fields: JSON = ["alg": "ES256", "typ": "dpop+jwt", "jwk": jwk]
        header = try encoder.encode(fields).base64URL
    }

    static func load(read: (String) throws -> Data?, write: (Data?, String) throws -> Void) throws -> Self {
        let name = "device-proof-key"
        if let data = try read(name) {
            return try ProofKey(P256.Signing.PrivateKey(rawRepresentation: data))
        }
        let key = P256.Signing.PrivateKey()
        try write(key.rawRepresentation, name)
        return try ProofKey(key)
    }

    func sign(method: String, url: URL, accessToken: String? = nil) throws -> String {
        let origin = try PairingLink.origin(url)
        let path = url.path(percentEncoded: true)
        let target = origin.absoluteString + (path.hasPrefix("/") ? String(path.dropFirst()) : path)
        var claims: JSON = [
            "htm": .string(method.uppercased()), "htu": .string(target),
            "iat": .number(floor(Date().timeIntervalSince1970)), "jti": .string(UUID().uuidString),
        ]
        if let accessToken { claims["ath"] = .string(Data(accessToken.utf8).digest) }
        let input = header + "." + (try JSONEncoder().encode(claims)).base64URL
        let signature = try key.signature(for: Data(input.utf8))
        return input + "." + signature.rawRepresentation.base64URL
    }
}
