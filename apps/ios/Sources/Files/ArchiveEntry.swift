import Foundation
import zlib

// Plain entries share the download. Protected entries are unlocked in memory.
// Archive paths are display data, never filesystem paths.
struct ArchiveEntry: Sendable {
    let path: String
    var name: String { (path as NSString).lastPathComponent }
    let size: Int
    private var compressed: Data
    private let deflated: Bool
    private let checksum: Int?

    static let limit = 50 * 1024 * 1024
    private static let previewLimit = 10 * 1024 * 1024

    enum Problem: LocalizedError {
        case tooLarge, limits, unsafePath, unsupported, damaged, entryTooLarge, locked, unlockFailed

        var errorDescription: String? {
            switch self {
            case .tooLarge: String(localized: "This ZIP exceeds the 50 MiB preview limit.")
            case .limits: String(localized: "This ZIP exceeds the safe extraction limits.")
            case .unsafePath: String(localized: "This ZIP contains a link, an unsafe path or a duplicate name.")
            case .unsupported: String(localized: "This ZIP uses an unsupported format.")
            case .damaged: String(localized: "This ZIP is incomplete or damaged.")
            case .entryTooLarge: String(localized: "This file exceeds the 10 MiB preview limit.")
            case .locked: String(localized: "Enter the password to open this ZIP.")
            case .unlockFailed: String(localized: "Check the password or get a new copy of the ZIP.")
            }
        }
    }

    @concurrent static func read(from url: URL, password: String? = nil) async throws -> [Self] {
        try Task.checkCancellation()
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let size = try file.seekToEnd()
        guard size <= limit else { throw Problem.tooLarge }
        guard size >= 22 else { throw Problem.damaged }
        try file.seek(toOffset: 0)
        guard let data = try file.read(upToCount: Int(size)), data.count == size else { throw Problem.damaged }
        try Task.checkCancellation()
        return try entries(in: data, password: password)
    }

    private static func entries(in data: Data, password: String?) throws -> [Self] {
        func short(_ i: Int) -> Int { Int(data[i]) | Int(data[i + 1]) << 8 }
        func long(_ i: Int) -> Int { short(i) | short(i + 2) << 16 }

        // A classic single-disk ZIP ends in a 22-byte record and an optional 16-bit comment.
        let last = data.count - 22
        guard let end = stride(from: last, through: max(0, last - 65535), by: -1).first(where: {
            long($0) == 0x06054b50 && $0 + short($0 + 20) == last
        }) else { throw Problem.damaged }
        guard long(end + 4) == 0, short(end + 8) == short(end + 10),
              short(end + 10) != 0xffff, long(end + 16) != 0xffffffff else { throw Problem.unsupported }
        guard short(end + 10) <= 2048 else { throw Problem.limits }
        guard long(end + 16) + long(end + 12) == end else { throw Problem.damaged }

        let directory = long(end + 16)
        var offset = directory
        var paths = Set<String>()
        var ranges: [Range<Int>] = []
        var entries: [Self] = []
        var protected: [(Int, ArchiveEncryption)] = []
        var total = 0
        for _ in 0..<short(end + 10) {
            try Task.checkCancellation()
            guard offset + 46 <= end, long(offset) == 0x02014b50, short(offset + 34) == 0 else { throw Problem.damaged }
            let flags = short(offset + 8), method = short(offset + 10), checksum = long(offset + 16)
            let packed = long(offset + 20), size = long(offset + 24), length = short(offset + 28)
            let kind = short(offset + 40) & 0xf000
            let local = long(offset + 42)
            let name = (offset + 46)..<(offset + 46 + length)
            let extra = name.upperBound..<(name.upperBound + short(offset + 30))
            offset = extra.upperBound + short(offset + 32)
            total += size
            guard offset <= end else { throw Problem.damaged }
            guard flags & ~0x080f == 0 else { throw Problem.unsupported }
            guard total <= limit, total <= data.count * 200 else { throw Problem.limits }
            guard (1...1024).contains(length), let path = String(data: data[name], encoding: .utf8),
                  valid(path), paths.insert(path).inserted,
                  kind == 0 || kind == (path.hasSuffix("/") ? 0x4000 : 0x8000) else { throw Problem.unsafePath }
            guard !path.hasSuffix("/") || size == 0 else { throw Problem.damaged }

            // Bound and cross-check the local header before slicing its payload.
            guard local + 30 <= directory, long(local) == 0x04034b50,
                  short(local + 6) == flags, short(local + 8) == method, short(local + 26) == length else { throw Problem.damaged }
            let start = local + 30 + length + short(local + 28)
            let body = start..<(start + packed)
            guard body.upperBound <= directory, data[name] == data[local + 30..<local + 30 + length] else { throw Problem.damaged }
            var compression = method
            var crc: Int? = checksum
            var payloadSize = packed
            if flags & 1 != 0 {
                let protection: ArchiveEncryption
                if method == 99 {
                    let aes = try ArchiveEncryption.aesInfo(data[extra])
                    guard try ArchiveEncryption.aesInfo(data[local + 30 + length..<start]) == aes else { throw Problem.damaged }
                    compression = aes.method
                    if aes.version == 2 {
                        guard checksum == 0 else { throw Problem.damaged }
                        crc = nil
                    }
                    protection = .aes(keySize: aes.keySize)
                } else {
                    protection = .traditional(check: flags & 8 != 0 ? data[local + 11] : UInt8(checksum >> 24))
                }
                // zip.js marks empty stored files as encrypted but emits no payload or encryption header.
                if packed > 0 {
                    payloadSize -= protection.overhead
                    protected.append((entries.count, protection))
                } else if size != 0 || compression != 0 || checksum != 0 { throw Problem.damaged }
            }
            guard compression == 0 || compression == 8 else { throw Problem.unsupported }
            guard payloadSize >= 0, compression != 0 || payloadSize == size else { throw Problem.damaged }
            var fields = local + 14
            var stop = body.upperBound
            if flags & 8 != 0 {
                fields = stop
                guard fields + 12 <= directory else { throw Problem.damaged }
                if long(fields) == 0x08074b50 { fields += 4 }
                stop = fields + 12
            }
            guard stop <= directory, long(fields) == checksum,
                  long(fields + 4) == packed, long(fields + 8) == size else { throw Problem.damaged }
            ranges.append(local..<stop)
            entries.append(Self(path: path, size: size, compressed: data[body], deflated: compression == 8, checksum: crc))
        }
        guard offset == end else { throw Problem.damaged }
        ranges.sort { $0.lowerBound < $1.lowerBound }
        for (previous, next) in zip(ranges, ranges.dropFirst()) where previous.overlaps(next) { throw Problem.damaged }
        for (index, protection) in protected {
            guard let password else { throw Problem.locked }
            try Task.checkCancellation()
            entries[index] = try entries[index].unlocked(using: protection, password: password)
        }
        return entries
    }

    private func unlocked(using protection: ArchiveEncryption, password: String) throws -> Self {
        var entry = self
        switch protection {
        case .aes(let keySize):
            entry.compressed = try ArchiveEncryption.aes(compressed, password: password, keySize: keySize)
        case .traditional(let check):
            func decode(_ bytes: some Sequence<UInt8>) throws {
                entry.compressed = try ArchiveEncryption.traditional(compressed, password: bytes, check: check)
                // ZipCrypto checks just one byte. Verify size and CRC before accepting a preview.
                if size <= Self.previewLimit, !path.hasSuffix("/") {
                    do { _ = try entry.contents() }
                    catch Problem.damaged { throw Problem.unlockFailed }
                }
            }
            do { try decode(password.utf8) }
            catch Problem.unlockFailed where !password.utf8.allSatisfy({ $0 < 128 }) {
                // zip.js uses the low byte of each UTF-16 code unit for legacy ZIP passwords.
                try decode(password.utf16.lazy.map { UInt8(truncatingIfNeeded: $0) })
            }
        }
        return entry
    }

    private static func valid(_ path: String) -> Bool {
        guard path.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return false }
        let name = path.hasSuffix("/") ? path.dropLast() : path[...]
        let parts = name.split(separator: "/", omittingEmptySubsequences: false)
        return parts.count <= 32 && parts.allSatisfy {
            (1...255).contains($0.utf8.count) && $0 != "." && $0 != ".." &&
                !$0.unicodeScalars.contains(where: { $0 == "/" || $0 == "\\" || $0 == ":" })
        }
    }

    func contents() throws -> Data {
        try Task.checkCancellation()
        guard !path.hasSuffix("/") else { throw Problem.damaged }
        guard size <= Self.previewLimit else { throw Problem.entryTooLarge }
        let bytes = try deflated ? inflateBytes() : compressed
        if let checksum {
            let crc = bytes.withUnsafeBytes { crc32(0, $0.bindMemory(to: Bytef.self).baseAddress, uInt(bytes.count)) }
            guard crc == checksum else { throw Problem.damaged }
        }
        return bytes
    }

    private func inflateBytes() throws -> Data {
        var stream = z_stream()
        guard inflateInit2_(&stream, -MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
            throw Problem.damaged
        }
        defer { inflateEnd(&stream) }
        // One spare byte lets zlib finish even for an empty file and detects understated sizes.
        var result = Data(count: size + 1)
        try compressed.withUnsafeBytes { input in
            try result.withUnsafeMutableBytes { output in
                stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(input.count)
                stream.next_out = output.bindMemory(to: Bytef.self).baseAddress
                stream.avail_out = uInt(output.count)
                guard inflate(&stream, Z_FINISH) == Z_STREAM_END, stream.avail_in == 0,
                      stream.total_out == size else { throw Problem.damaged }
            }
        }
        result.removeLast()
        return result
    }
}
