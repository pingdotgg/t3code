import CommonCrypto
import Foundation
import zlib

enum ArchiveEncryption {
    case traditional(check: UInt8)
    case aes(keySize: Int)

    typealias Problem = ArchiveEntry.Problem

    var overhead: Int {
        switch self {
        case .traditional: 12
        case .aes(let keySize): keySize / 2 + 2 + 10
        }
    }

    // WinZip stores the actual compression method in the AES field in both headers.
    static func aesInfo(_ extra: Data) throws -> (version: Int, keySize: Int, method: Int) {
        func short(_ i: Int) -> Int { Int(extra[i]) | Int(extra[i + 1]) << 8 }
        var result: (Int, Int, Int)?
        var i = extra.startIndex
        while i < extra.endIndex {
            guard i + 4 <= extra.endIndex else { throw Problem.damaged }
            let length = short(i + 2)
            guard i + 4 + length <= extra.endIndex else { throw Problem.damaged }
            if short(i) == 0x9901 {
                guard result == nil, length == 7, short(i + 6) == 0x4541 else { throw Problem.unsupported }
                let version = short(i + 4), strength = Int(extra[i + 8])
                guard (1...2).contains(version), (1...3).contains(strength) else { throw Problem.unsupported }
                result = (version, (strength + 1) * 8, short(i + 9))
            }
            i += 4 + length
        }
        guard let result else { throw Problem.damaged }
        return result
    }

    // APPNOTE section 6.1. Only used to read older archives.
    static func traditional(_ body: Data, password: some Sequence<UInt8>, check: UInt8) throws -> Data {
        guard body.count >= 12 else { throw Problem.damaged }
        guard let table = get_crc_table() else { throw Problem.unsupported }
        var a: UInt32 = 0x12345678, b: UInt32 = 0x23456789, c: UInt32 = 0x34567890
        func update(_ byte: UInt8) {
            a = (a >> 8) ^ UInt32(table[Int((a ^ UInt32(byte)) & 255)])
            b = (b &+ (a & 255)) &* 134775813 &+ 1
            c = (c >> 8) ^ UInt32(table[Int((c ^ (b >> 24)) & 255)])
        }
        for byte in password { update(byte) }
        func decode(_ byte: UInt8) -> UInt8 {
            let v = c | 2
            let result = byte ^ UInt8(truncatingIfNeeded: (v &* (v ^ 1)) >> 8)
            update(result)
            return result
        }
        var last: UInt8 = 0
        for byte in body.prefix(12) { last = decode(byte) }
        guard last == check else { throw Problem.unlockFailed }
        var data = Data(body.dropFirst(12))
        try data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            for i in bytes.indices {
                if i & 0xffff == 0 { try Task.checkCancellation() }
                bytes[i] = decode(bytes[i])
            }
        }
        return data
    }

    static func aes(_ body: Data, password: String, keySize: Int) throws -> Data {
        let overhead = Self.aes(keySize: keySize).overhead
        guard [16, 24, 32].contains(keySize), body.count >= overhead else { throw Problem.damaged }
        let saltSize = keySize / 2
        let salt = Array(body.prefix(saltSize))
        let derivedSize = 2 * keySize + 2
        var keys = [UInt8](repeating: 0, count: derivedSize)
        defer { _ = keys.withUnsafeMutableBytes { memset_s($0.baseAddress, $0.count, 0, $0.count) } }
        let status = password.withCString { text in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), text, password.utf8.count, salt, saltSize,
                                 CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1), 1000, &keys, derivedSize)
        }
        guard status == kCCSuccess else { throw Problem.unsupported }
        let count = body.count - overhead
        try body.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            guard let start = bytes.baseAddress else { throw Problem.damaged }
            try keys.withUnsafeBytes { material in
                guard let key = material.baseAddress,
                      timingsafe_bcmp(key + 2 * keySize, start + saltSize, 2) == 0 else { throw Problem.unlockFailed }
                let encrypted = start + saltSize + 2
                var tag = [UInt8](repeating: 0, count: Int(CC_SHA1_DIGEST_LENGTH))
                CCHmac(CCHmacAlgorithm(kCCHmacAlgSHA1), key + keySize, keySize, encrypted, count, &tag)
                guard timingsafe_bcmp(tag, encrypted + count, 10) == 0 else { throw Problem.damaged }
            }
        }
        // CommonCrypto's CTR mode is big-endian. WinZip numbers the counter blocks
        // from one in little-endian order. Encrypt only those blocks, in bounded batches.
        var data = Data(body.dropFirst(saltSize + 2).dropLast(10))
        var counters = [UInt64](repeating: 0, count: 8192)
        var mask = [UInt8](repeating: 0, count: 65536)
        try data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            for offset in stride(from: 0, to: count, by: mask.count) {
                try Task.checkCancellation()
                let n = min(count - offset, mask.count)
                let blocks = (n + 15) / 16
                for i in 0..<blocks { counters[2 * i] = UInt64(offset / 16 + i + 1).littleEndian }
                var written = 0
                let status = CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionECBMode),
                                     keys, keySize, nil, counters, blocks * 16, &mask, blocks * 16, &written)
                guard status == kCCSuccess, written == blocks * 16 else { throw Problem.unsupported }
                for i in 0..<n { bytes[offset + i] ^= mask[i] }
            }
        }
        return data
    }
}
