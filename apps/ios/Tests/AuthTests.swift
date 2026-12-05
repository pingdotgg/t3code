import CryptoKit
import XCTest
@testable import T3Code

final class AuthTests: XCTestCase {
    @MainActor
    func testCloudRemovalDetachesBeforeCleanupAndSurvivesFailedWritesAndRelaunch() async throws {
        let key = UUID().uuidString
        let pending = key + ".pendingCloudRemoval"
        defer {
            for name in [key, pending] { UserDefaults.standard.removeObject(forKey: name) }
        }
        func session(_ id: String, cloud: Bool) -> EnvironmentAuth.Session {
            let host = SavedEnvironment(id: id, name: id, baseURL: URL(string: "https://example.invalid")!,
                                        isCloud: cloud, permissions: [])
            return .init(environment: host, token: "fixture", expires: .distantFuture)
        }
        let direct = session("both", cloud: false)
        let entries = [session("both", cloud: true), direct, session("cloud", cloud: true)]
        UserDefaults.standard.set(try JSONEncoder().encode(entries), forKey: key)
        let failing = EnvironmentAuth(storageKey: key, read: { UserDefaults.standard.data(forKey: $0) },
                                      write: { _, _ in throw EnvironmentAuthError.keychain },
                                      discard: { id in
                                          XCTAssertEqual(id, "cloud")
                                          throw CocoaError(.fileWriteNoPermission)
                                      })
        let initial = try await failing.saved()
        XCTAssertEqual(initial.map(\.id), ["both", "cloud"])
        var detached: [SavedEnvironment]?
        do {
            try await failing.removeCloud { detached = $0 }
            XCTFail("A failed write must be reported")
        } catch EnvironmentAuthError.keychain {}
        XCTAssertEqual(detached, [direct.environment])

        let relaunched = EnvironmentAuth(storageKey: key, read: { UserDefaults.standard.data(forKey: $0) },
            write: { UserDefaults.standard.set($0, forKey: $1) },
            discard: { id in
                XCTAssertEqual(id, "cloud")
                throw CocoaError(.fileWriteNoPermission)
            })
        let remaining = try await relaunched.saved()
        XCTAssertEqual(remaining, [direct.environment])
        XCTAssertEqual(UserDefaults.standard.stringArray(forKey: pending), ["cloud"])
        let repaired = EnvironmentAuth(storageKey: key, read: { UserDefaults.standard.data(forKey: $0) },
            write: { UserDefaults.standard.set($0, forKey: $1) },
            discard: { XCTAssertEqual($0, "cloud") })
        let restored = try await repaired.saved()
        XCTAssertEqual(restored, [direct.environment])
        XCTAssertNil(UserDefaults.standard.object(forKey: pending))
        let data = try XCTUnwrap(UserDefaults.standard.data(forKey: key))
        XCTAssertEqual(try JSONDecoder().decode([EnvironmentAuth.Session].self, from: data).map(\.environment),
                       [direct.environment])
    }

    func testHostedPairingInsideAppLinkUsesTheBackendAndDecodesTheCodeOnce() throws {
        let inner = "https://app.t3.codes/pair?host=https%3A%2F%2FMac.example%3A443%2F#token=ABC%2B123"
        for scheme in ["t3code", "t3code-native"] {
            var link = URLComponents(string: "\(scheme)://pair")!
            link.queryItems = [.init(name: "pairingUrl", value: inner)]
            let parsed = try PairingLink(XCTUnwrap(link.string))
            XCTAssertEqual(parsed.baseURL.absoluteString, "https://mac.example/")
            XCTAssertEqual(parsed.credential, "ABC+123")
        }
    }

    func testManualAddressDoesNotTakeAnAlternateHostFromTheQuery() throws {
        let address = try PairingLink.address("192.168.1.2:3773/pair?host=other.example#token=unused")
        XCTAssertEqual(address.absoluteString, "http://192.168.1.2:3773/")
        XCTAssertEqual(try PairingLink.address("my-mac.local").absoluteString, "https://my-mac.local/")
        XCTAssertEqual(try PairingLink("http://[::1]:3773/pair#token=123").baseURL.absoluteString, "http://[::1]:3773/")
        XCTAssertThrowsError(try PairingLink("file:///pair#token=123"))
        XCTAssertThrowsError(try PairingLink("https://name@host.example/#token=123"))
        XCTAssertThrowsError(try PairingLink("https://host.example/pair"))
    }

    func testProofBindsTheMethodPathAndTokenToTheSameDeviceKey() throws {
        let key = P256.Signing.PrivateKey()
        let signer = try ProofKey(key)
        let url = try XCTUnwrap(URL(string: "https://Host.example:443/api/a%20b?cursor=4#ignored"))
        let proof = try signer.sign(method: "post", url: url, accessToken: "example")
        let parts = proof.split(separator: ".")
        guard parts.count == 3 else { return XCTFail("Expected a compact JWT") }

        let header = try JSON(data: decode(parts[0]))
        let body = try JSON(data: decode(parts[1]))
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: decode(parts[2]))
        let input = Data(parts.prefix(2).joined(separator: ".").utf8)
        XCTAssertTrue(key.publicKey.isValidSignature(signature, for: input))
        XCTAssertEqual(header["typ"], "dpop+jwt")
        XCTAssertEqual(header["alg"], "ES256")
        let x = try XCTUnwrap(header["jwk"]["x"].string)
        let y = try XCTUnwrap(header["jwk"]["y"].string)
        let canonical = #"{"crv":"P-256","kty":"EC","x":"\#(x)","y":"\#(y)"}"#
        XCTAssertEqual(try decode(signer.thumbprint[...]), Data(SHA256.hash(data: Data(canonical.utf8))))
        XCTAssertEqual(body["htm"], "POST")
        XCTAssertEqual(body["htu"], "https://host.example/api/a%20b")
        XCTAssertEqual(body["ath"], "UNhY4JhezH9gQYqvDMWrWH9CwlcKiECVqejMrND2VFw")

        let next = try signer.sign(method: "POST", url: url).split(separator: ".")
        let nextBody = try JSON(data: decode(next[1]))
        XCTAssertNotEqual(nextBody["jti"], body["jti"])
        XCTAssertNil(nextBody.object?["ath"])
    }

    private func decode(_ segment: Substring) throws -> Data {
        var base64 = segment.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while !base64.count.isMultiple(of: 4) { base64.append("=") }
        return try XCTUnwrap(Data(base64Encoded: base64))
    }
}
