import Foundation

// Match the mobile preview limits. Keep the original document for editing and copying.
struct DelimitedPreview: Sendable {
    private static let comma = UInt8(ascii: ","), semicolon = UInt8(ascii: ";"), quote = UInt8(ascii: "\"")
    private static let cr = UInt8(ascii: "\r"), lf = UInt8(ascii: "\n")

    private(set) var rows: [[String]] = []
    private(set) var truncated = false

    init(_ text: String, tsv: Bool, complete: Bool) {
        let bytes = Array(text.utf8)
        var i = bytes.starts(with: [0xef, 0xbb, 0xbf]) ? 3 : 0
        while i < bytes.count, bytes[i] == Self.lf || bytes[i] == Self.cr { i += 1 }
        let delimiter = tsv ? UInt8(ascii: "\t") : Self.csvDelimiter(bytes[i...], complete: complete)
        var row: [String] = []
        var cell: [UInt8] = []
        var quoted = false
        var start = i
        func finishCell() {
            defer { cell.removeAll(keepingCapacity: true) }
            guard row.count < 30 else { truncated = true; return }
            var value = String(decoding: cell, as: UTF8.self)
            if value.utf16.count > 2_000 {
                var part = value.utf16.prefix(2_000)
                if let last = part.last, UTF16.isLeadSurrogate(last) { part = part.dropLast() }
                value = String(decoding: part, as: UTF16.self)
                truncated = true
            }
            row.append(value)
        }
        while i < bytes.count {
            let byte = bytes[i]
            i += 1
            if byte == Self.quote {
                if quoted, i < bytes.count, bytes[i] == Self.quote {
                    i += 1
                } else if quoted || cell.isEmpty {
                    quoted.toggle()
                    continue
                }
            }
            if !quoted, byte == delimiter || byte == Self.lf || byte == Self.cr {
                finishCell()
                if byte != delimiter {
                    if byte == Self.cr, i < bytes.count, bytes[i] == Self.lf { i += 1 }
                    rows.append(row)
                    if rows.count == 100 {
                        truncated = truncated || i < bytes.count
                        return
                    }
                    row = []
                    start = i
                }
            } else if cell.count < 8_000 {
                cell.append(byte)
            } else {
                truncated = true
            }
        }
        if start < i {
            finishCell()
            rows.append(row)
        }
        truncated = truncated || quoted
    }

    // Compare unquoted separators across records. A tie favors commas.
    private static func csvDelimiter(_ bytes: ArraySlice<UInt8>, complete: Bool) -> UInt8 {
        var header: (commas: Int, semis: Int)?
        var commas = 0, semis = 0, records = 0
        var fieldStart = true, recordStart = true, quoted = false, quotedFirst = false
        var i = bytes.startIndex
        while i < bytes.endIndex {
            let byte = bytes[i]
            i += 1
            if quoted {
                if byte == Self.quote {
                    if i < bytes.endIndex, bytes[i] == Self.quote { i += 1; continue }
                    quoted = false
                    if quotedFirst, i < bytes.endIndex, bytes[i] == Self.comma || bytes[i] == Self.semicolon { return bytes[i] }
                }
                continue
            }
            if byte == Self.lf || byte == Self.cr {
                guard !recordStart else { continue }
                if let header {
                    if semis != header.semis { return Self.comma }
                    if header.commas == 0 || commas != header.commas { return Self.semicolon }
                    records += 1
                } else {
                    if semis == 0 { return Self.comma }
                    header = (commas, semis)
                }
                commas = 0
                semis = 0
                fieldStart = true
                recordStart = true
                continue
            }
            if byte == Self.quote, fieldStart { quoted = true; quotedFirst = recordStart }
            if byte == Self.comma { commas += 1 }
            if byte == Self.semicolon { semis += 1 }
            fieldStart = byte == Self.comma || byte == Self.semicolon
            recordStart = false
        }
        guard let header else { return complete && !quoted && semis > commas ? Self.semicolon : Self.comma }
        if complete, !quoted, !recordStart {
            return semis == header.semis && (header.commas == 0 || commas != header.commas) ? Self.semicolon : Self.comma
        }
        if records > 0 { return Self.comma }
        if complete { return header.semis > header.commas ? Self.semicolon : Self.comma }
        return header.commas == 0 && semis <= header.semis ? Self.semicolon : Self.comma
    }
}
