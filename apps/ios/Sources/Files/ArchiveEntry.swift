import Foundation
import zlib

// Only the directory and headers are read up front. Each entry holds a slice of the
// same immutable download. Archive paths are display data, never filesystem paths.
struct ArchiveEntry: Sendable {
    let path: String
    var name: String { (path as NSString).lastPathComponent }
    let size: Int
    private let compressed: Data
    private let deflated: Bool
    private let checksum: Int

    static let limit = 50 * 1024 * 1024

    enum Problem: LocalizedError {
        case tooLarge, limits, unsafePath, unsupported, damaged, entryTooLarge

        var errorDescription: String? {
            switch self {
            case .tooLarge: String(localized: "This ZIP exceeds the 50 MiB preview limit.")
            case .limits: String(localized: "This ZIP exceeds the safe extraction limits.")
            case .unsafePath: String(localized: "This ZIP contains a link, an unsafe path or a duplicate name.")
            case .unsupported: String(localized: "This ZIP uses encryption or an unsupported format.")
            case .damaged: String(localized: "This ZIP is incomplete or damaged.")
            case .entryTooLarge: String(localized: "This file exceeds the 10 MiB preview limit.")
            }
        }
    }

    @concurrent static func read(from url: URL) async throws -> [Self] {
        try Task.checkCancellation()
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let size = try file.seekToEnd()
        guard size <= limit else { throw Problem.tooLarge }
        guard size >= 22 else { throw Problem.damaged }
        try file.seek(toOffset: 0)
        guard let data = try file.read(upToCount: Int(size)), data.count == size else { throw Problem.damaged }
        try Task.checkCancellation()
        return try entries(in: data)
    }

    private static func entries(in data: Data) throws -> [Self] {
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
        var total = 0
        for _ in 0..<short(end + 10) {
            try Task.checkCancellation()
            guard offset + 46 <= end, long(offset) == 0x02014b50, short(offset + 34) == 0 else { throw Problem.damaged }
            let flags = short(offset + 8), method = short(offset + 10), checksum = long(offset + 16)
            let packed = long(offset + 20), size = long(offset + 24), length = short(offset + 28)
            let kind = short(offset + 40) & 0xf000
            let local = long(offset + 42)
            let name = (offset + 46)..<(offset + 46 + length)
            offset = name.upperBound + short(offset + 30) + short(offset + 32)
            total += size
            guard offset <= end else { throw Problem.damaged }
            guard flags & ~0x080e == 0, method == 8 || method == 0 else { throw Problem.unsupported }
            guard total <= limit, total <= data.count * 200 else { throw Problem.limits }
            guard (1...1024).contains(length), let path = String(data: data[name], encoding: .utf8),
                  valid(path), paths.insert(path).inserted,
                  kind == 0 || kind == (path.hasSuffix("/") ? 0x4000 : 0x8000) else { throw Problem.unsafePath }
            guard method != 0 || packed == size, !path.hasSuffix("/") || size == 0 else { throw Problem.damaged }

            // Bound and cross-check the local header before slicing its payload.
            guard local + 30 <= directory, long(local) == 0x04034b50,
                  short(local + 6) == flags, short(local + 8) == method, short(local + 26) == length else { throw Problem.damaged }
            let start = local + 30 + length + short(local + 28)
            let body = start..<(start + packed)
            guard body.upperBound <= directory, data[name] == data[local + 30..<local + 30 + length] else { throw Problem.damaged }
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
            entries.append(Self(path: path, size: size, compressed: data[body], deflated: method == 8, checksum: checksum))
        }
        guard offset == end else { throw Problem.damaged }
        ranges.sort { $0.lowerBound < $1.lowerBound }
        for (previous, next) in zip(ranges, ranges.dropFirst()) where previous.overlaps(next) { throw Problem.damaged }
        return entries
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
        guard size <= 10 * 1024 * 1024 else { throw Problem.entryTooLarge }
        let bytes = try deflated ? inflateBytes() : compressed
        let crc = bytes.withUnsafeBytes { crc32(0, $0.bindMemory(to: Bytef.self).baseAddress, uInt(bytes.count)) }
        guard crc == checksum else { throw Problem.damaged }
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
