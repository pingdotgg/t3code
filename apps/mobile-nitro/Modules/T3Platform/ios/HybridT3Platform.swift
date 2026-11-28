internal import CryptoKit
internal import Foundation
internal import NitroModules
internal import Security
internal import UIKit

final class HybridT3Platform: HybridT3PlatformSpec {
  private static let keychainService = "com.t3tools.nitrotrial.secure-store"

  func randomBytes(length: Double) throws -> ArrayBuffer {
    var bytes = Data(count: Int(length))
    let status = bytes.withUnsafeMutableBytes { pointer in
      SecRandomCopyBytes(kSecRandomDefault, Int(length), pointer.baseAddress!)
    }
    guard status == errSecSuccess else {
      throw RuntimeError("SecRandomCopyBytes failed with status \(status)")
    }
    return try ArrayBuffer.copy(data: bytes)
  }

  func digest(algorithm: String, data: ArrayBuffer) throws -> ArrayBuffer {
    let input = data.toData(copyIfNeeded: false)
    let output: Data
    switch algorithm {
    case "MD5": output = Data(Insecure.MD5.hash(data: input))
    case "SHA-1": output = Data(Insecure.SHA1.hash(data: input))
    case "SHA-256": output = Data(SHA256.hash(data: input))
    case "SHA-384": output = Data(SHA384.hash(data: input))
    case "SHA-512": output = Data(SHA512.hash(data: input))
    default: throw RuntimeError("Unsupported digest algorithm \(algorithm)")
    }
    return try ArrayBuffer.copy(data: output)
  }

  func getSecureItem(key: String) throws -> String? {
    var query = Self.query(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw RuntimeError("Keychain read failed with status \(status)")
    }
    return String(decoding: data, as: UTF8.self)
  }

  func setSecureItem(key: String, value: String) throws {
    let data = Data(value.utf8)
    let update = [kSecValueData as String: data] as CFDictionary
    var status = SecItemUpdate(Self.query(key) as CFDictionary, update)
    if status == errSecItemNotFound {
      var insert = Self.query(key)
      insert[kSecValueData as String] = data
      insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(insert as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw RuntimeError("Keychain write failed with status \(status)")
    }
  }

  func removeSecureItem(key: String) throws {
    let status = SecItemDelete(Self.query(key) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw RuntimeError("Keychain delete failed with status \(status)")
    }
  }

  func generateDpopKey() throws -> ArrayBuffer {
    let key = P256.Signing.PrivateKey()
    return try ArrayBuffer.copy(data: key.rawRepresentation + key.publicKey.x963Representation)
  }

  func dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer) throws -> Bool {
    let key = try P256.Signing.PrivateKey(rawRepresentation: privateKey.toData(copyIfNeeded: true))
    return key.publicKey.x963Representation == publicKey.toData(copyIfNeeded: true)
  }

  func signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer) throws -> ArrayBuffer {
    let key = try P256.Signing.PrivateKey(rawRepresentation: privateKey.toData(copyIfNeeded: true))
    let signature = try key.signature(for: signingInput.toData(copyIfNeeded: true))
    return try ArrayBuffer.copy(data: signature.rawRepresentation)
  }

  func readCacheFile(path: String) throws -> any Promise<String?> {
    return .async {
      let url = try Self.cacheURL(path)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try String(contentsOf: url, encoding: .utf8)
    }
  }

  func writeCacheFile(path: String, contents: String) throws -> any Promise<Void> {
    return .async {
      let url = try Self.cacheURL(path)
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(contents.utf8).write(to: url, options: .atomic)
    }
  }

  func removeCacheFiles(path: String) throws -> any Promise<Void> {
    return .async {
      let url = try Self.cacheURL(path)
      guard FileManager.default.fileExists(atPath: url.path) else { return }
      try FileManager.default.removeItem(at: url)
    }
  }

  func openURL(url: String) throws -> any Promise<Bool> {
    return .async { @MainActor in
      guard let target = URL(string: url), UIApplication.shared.canOpenURL(target) else { return false }
      return await UIApplication.shared.open(target)
    }
  }

  /// Caches/t3code/<path>. The system may purge it, which only costs a refetch.
  private static func cacheURL(_ path: String) throws -> URL {
    let components = path.split(separator: "/")
    guard !components.isEmpty, !components.contains(where: { $0 == ".." || $0 == "." }) else {
      throw RuntimeError("Invalid cache path \(path)")
    }
    let base = try FileManager.default
      .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("t3code", isDirectory: true)
    return components.reduce(base) { $0.appendingPathComponent(String($1)) }
  }

  private static func query(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: key,
    ]
  }
}
