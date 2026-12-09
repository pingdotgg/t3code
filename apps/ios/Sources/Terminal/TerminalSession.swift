import Foundation

struct TerminalTab: Equatable {
    let id: String
    let label: String
    let cwd: String
    let worktreePath: String?
    let running: Bool

    init?(_ value: JSON, threadID: String) {
        guard value["threadId"].string == threadID,
            let id = value["terminalId"].string,
            let cwd = value["cwd"].string
        else { return nil }
        self.id = id
        label = value["label"].string ?? String(localized: "Terminal")
        self.cwd = cwd
        worktreePath = value["worktreePath"].string
        running = value["status"] == "running" || value["status"] == "starting"
    }
}

struct TerminalLocation: Equatable {
    let path: String
    let line: Int
    let absolute: Bool
    var column: Int?

    // Only an absolute diagnostic identifies the file after the shell changes directories.
    static func visible(in text: String, cwd: String) -> [Self] {
        let root = cwd.hasSuffix("/") ? cwd : cwd + "/"
        var result: [Self] = []
        for row in text.split(separator: "\n") {
            var source = row.drop(while: { $0 == " " || $0 == "\t" })
            let rust = source.hasPrefix("--> ")
            let include = source.hasPrefix("In file included from ")
            let continuation = source.hasPrefix("from ") && (source.startIndex != row.startIndex || source.last == ",")
            if rust { source = source.trimmingPrefix("--> ") }
            if include { source = source.trimmingPrefix("In file included from ") }
            if continuation { source = source.trimmingPrefix("from ") }
            let absolute = source.utf8.starts(with: root.utf8)
            if absolute { source = String(decoding: source.utf8.dropFirst(root.utf8.count), as: UTF8.self)[...] }
            if source.hasPrefix("./") { source = source.dropFirst(2) }
            guard let match = source.prefixMatch(of: #/([^:]+):([0-9]+)(?::([0-9]+))?/#),
                  let line = Int32(match.2), line > 0 else { continue }
            let tail = source[match.range.upperBound...]
            if rust {
                guard match.3 != nil, tail.allSatisfy(\.isWhitespace) else { continue }
            } else if (include || continuation) && tail.first == "," {
                guard tail.dropFirst().allSatisfy(\.isWhitespace) else { continue }
            } else {
                guard tail.first == ":", tail.dropFirst().first?.isWhitespace != false else { continue }
            }
            let file = String(match.1)
            // Don't treat a shell prompt and the command after it as a relative filename.
            if !absolute && file.contains(#/(?:^| )[$%#>] /#) { continue }
            guard isFilePath(file), !(file as NSString).pathExtension.isEmpty else { continue }
            let column = match.3.flatMap { Int32($0) } ?? 0
            let location = Self(path: file, line: Int(line), absolute: absolute, column: column > 0 ? Int(column) : nil)
            if !result.contains(location) { result.append(location) }
            if result.count == 6 { break }
        }
        return result
    }

    func matches(_ candidate: String) -> Bool {
        guard Self.isFilePath(candidate) else { return false }
        return candidate.utf8.elementsEqual(path.utf8)
            || candidate.utf8.suffix(path.utf8.count + 1).elementsEqual(("/" + path).utf8)
    }

    private static func isFilePath(_ path: String) -> Bool {
        guard !path.hasPrefix("~"), !path.unicodeScalars.contains("\\"), !path.unicodeScalars.contains(":"),
              TerminalInput.canInsert(path) else { return false }
        return path.unicodeScalars.split(separator: "/", omittingEmptySubsequences: false)
            .allSatisfy { !$0.isEmpty && $0.first != " " && $0.last != " " && String($0) != "." && String($0) != ".." }
    }
}

struct TerminalTabs {
    let threadID: String
    private(set) var tabs: [TerminalTab] = []

    var preferred: String? {
        tabs.first(where: \.running)?.id ?? tabs.first?.id
    }

    var nextID: String {
        let used = Set(
            tabs.compactMap { tab -> Int? in
                let parts = tab.id.split(separator: "-", maxSplits: 2)
                guard parts.count >= 2, parts[0] == "term" || parts[0] == "terminal" else { return nil }
                return Int(parts[1])
            })
        var number = 1
        while used.contains(number) { number += 1 }
        return "term-\(number)"
    }

    mutating func receive(_ event: JSON) -> Bool {
        switch event["type"] {
        case "snapshot":
            tabs = (event["terminals"].array ?? []).compactMap { TerminalTab($0, threadID: threadID) }
        case "upsert":
            guard let tab = TerminalTab(event["terminal"], threadID: threadID) else { return false }
            if let index = tabs.firstIndex(where: { $0.id == tab.id }) {
                guard tabs[index] != tab else { return false }
                tabs[index] = tab
                return true
            }
            tabs.append(tab)
        case "remove":
            guard event["threadId"].string == threadID else { return false }
            tabs.removeAll { $0.id == event["terminalId"].string }
            return true
        default:
            return false
        }
        tabs.sort { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
        return true
    }
}

enum TerminalInput {
    private static let limit = 65_536

    // Other inline code remains available through the selection and message menus.
    static func isInlineCommand(_ text: String) -> Bool {
        text.prefixMatch(of: #/(?:sh|bash|zsh|git|swiftc?|xcrun|xcodebuild|cargo|python3?|node|npm|npx|pnpm|yarn|bun|vp) +[-\w./~"']/#) != nil
            && canInsert(text)
    }

    // Keep the reviewed line in one write. Never strip or replace characters on its way to the PTY.
    static func canInsert(_ text: String) -> Bool {
        guard text.utf16.count <= limit, text.utf8.contains(where: { $0 != 32 }) else { return false }
        return text.unicodeScalars.allSatisfy { scalar in
            if scalar == " " { return true }
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator, .spaceSeparator,
                 .privateUse, .unassigned, .surrogate:
                return false
            default:
                return !scalar.properties.isDefaultIgnorableCodePoint
            }
        }
    }

    static func paste(_ text: String) -> String {
        text.replacingOccurrences(of: #"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
    }

    static func control(_ input: String) -> String {
        if input.hasPrefix("\u{1B}["), input.count == 3, let last = input.last, "ABCD".contains(last) {
            return "\u{1B}[1;5\(last)"
        }
        if input == "?" { return "\u{7F}" }
        if input == " " { return "\0" }
        if input == "-" { return "\u{1F}" }
        guard let ascii = input.uppercased().first?.asciiValue, input.count == 1,
            (64...95).contains(ascii)
        else { return input }
        return String(UnicodeScalar(ascii - 64))
    }

    // The RPC limit counts JavaScript UTF-16 units. Splitting on a scalar keeps pairs intact.
    static func chunks(_ text: String) -> [String] {
        guard text.utf16.count > limit else { return [text] }
        var result: [String] = []
        var chunk = ""
        var count = 0
        for scalar in text.unicodeScalars {
            let length = scalar.value > 0xFFFF ? 2 : 1
            if count + length > limit {
                result.append(chunk)
                chunk = ""
                count = 0
            }
            chunk.unicodeScalars.append(scalar)
            count += length
        }
        result.append(chunk)
        return result
    }
}

// One writer per live PTY. Batch pending keystrokes while the last write crosses the network.
@MainActor
final class TerminalWriter {
    enum Input { case keys, reply, insertion }

    let subscription: RPCSubscription
    var checksProcess: Bool { (target["expectedPid"].int ?? 0) > 0 }
    private let rpc: RPCClient
    private let target: JSON
    private let onError: (Error) -> Void
    private var pending: [(text: String, kind: Input)] = []
    private var task: Task<Void, Never>?

    init(rpc: RPCClient, target: JSON, subscription: RPCSubscription, onError: @escaping (Error) -> Void) {
        self.rpc = rpc
        self.target = target
        self.subscription = subscription
        self.onError = onError
    }

    deinit { task?.cancel() }

    func write(_ text: String, as kind: Input) {
        guard !text.isEmpty else { return }
        if kind == .insertion, !checksProcess || !TerminalInput.canInsert(text) { return }
        if kind == .keys, pending.last?.kind == .keys {
            pending[pending.count - 1].text += text
        } else {
            pending.append((text, kind))
        }
        guard task == nil else { return }
        task = Task { [weak self, rpc, target, subscription] in
            defer { self?.task = nil }
            do {
                while self?.pending.isEmpty == false, let next = self?.pending.removeFirst() {
                    try await Self.send(next.text, reply: next.kind == .reply, rpc: rpc, target: target, subscription: subscription)
                }
            } catch {
                self?.pending.removeAll()
                if !Task.isCancelled { self?.onError(error) }
            }
        }
    }

    private nonisolated static func send(_ text: String, reply: Bool, rpc: RPCClient, target: JSON,
                                         subscription: RPCSubscription) async throws {
        try Task.checkCancellation()
        let chunks = TerminalInput.chunks(text)
        var request = target
        if reply { request["reply"] = true }
        do {
            for (index, chunk) in chunks.enumerated() {
                try Task.checkCancellation()
                request["data"] = .string(chunk)
                if chunks.count > 1 {
                    request["plainWrite"] = index == 0 ? "start" : index == chunks.count - 1 ? "end" : "continue"
                }
                _ = try await rpc.call("terminal.write", request, whileActive: subscription)
            }
        } catch {
            if request["plainWrite"] != .null {
                // Release the server's exclusive paste even if switching tabs canceled this task.
                request["plainWrite"] = "abort"
                request["data"] = ""
                Task { _ = try? await rpc.call("terminal.write", request) }
            }
            throw error
        }
    }
}
