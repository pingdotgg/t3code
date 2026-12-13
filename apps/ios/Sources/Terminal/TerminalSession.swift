import Foundation

struct TerminalScript {
    private let projectID: String
    private let root: String
    private let value: JSON
    let name: String
    let command: String
    let input: String?

    init?(_ value: JSON, project: Project) {
        guard let name = value["name"].string, !name.isEmpty, let command = value["command"].string,
              !command.isEmpty, value["id"].string?.isEmpty == false, !project.workspaceRoot.isEmpty else { return nil }
        projectID = project.id
        root = project.workspaceRoot
        self.value = value
        self.name = name
        self.command = command
        input = TerminalInput.script(command)
    }

    var label: String {
        switch (value["runOnWorktreeCreate"].bool == true, value["runOnSettle"].bool == true) {
        case (true, true): String(localized: "\(name) (setup, on settle)")
        case (true, false): String(localized: "\(name) (setup)")
        case (false, true): String(localized: "\(name) (on settle)")
        default: name
        }
    }

    var symbol: String {
        switch value["icon"].string {
        case "test": "flask"
        case "lint": "checklist"
        case "configure": "wrench.and.screwdriver"
        case "build": "hammer"
        case "debug": "ladybug"
        default: "play"
        }
    }

    func isCurrent(in project: Project, catalog: ProviderCatalog) -> Bool {
        project.id == projectID && root.utf8.elementsEqual(project.workspaceRoot.utf8) &&
            catalog.scripts(for: project).contains {
                $0 == value && $0["command"].string?.utf8.elementsEqual(command.utf8) == true
            }
    }

    func configure(_ parameters: inout JSON, worktreePath: String?) {
        var env: JSON = ["T3CODE_PROJECT_ROOT": .string(root)]
        if let worktreePath { env["T3CODE_WORKTREE_PATH"] = .string(worktreePath) }
        parameters["env"] = env
        parameters["stopOnSettle"] = .bool(value["stopOnSettle"].bool == true)
    }
}

// A terminal ID can be reused. The host rotates the generation on restart or clear.
struct TerminalRestoration: Codable, Equatable {
    let id: String
    var generation: String
    let pid: Int?

    init?(_ snapshot: JSON) {
        guard snapshot["status"] == "running", let id = snapshot["terminalId"].string, !id.isEmpty,
              let pid = snapshot["pid"].int, pid > 0,
              let generation = snapshot["sessionGeneration"].string, !generation.isEmpty else { return nil }
        self.id = id
        self.generation = generation
        self.pid = pid
    }

    func matches(_ tab: TerminalTab, cwd: String, worktreePath: String?) -> Bool {
        // Older bookmarks only have the ID and generation.
        guard tab.running, tab.id.utf8.elementsEqual(id.utf8), pid == nil || tab.pid == pid,
              tab.cwd.utf8.elementsEqual(cwd.utf8) else { return false }
        if let worktreePath { return tab.worktreePath?.utf8.elementsEqual(worktreePath.utf8) == true }
        return tab.worktreePath == nil
    }
}

struct TerminalTab: Equatable {
    let id: String
    let label: String
    let cwd: String
    let worktreePath: String?
    let running: Bool
    let pid: Int?

    init?(_ value: JSON, threadID: String) {
        guard value["threadId"].string == threadID,
            let id = value["terminalId"].string,
            let cwd = value["cwd"].string
        else { return nil }
        self.id = id
        let name = value["label"].string
        if name == "spawn-helper" {
            label = String(localized: "Terminal") + (Self.number(id).map { " \($0)" } ?? "")
        } else {
            label = name ?? String(localized: "Terminal")
        }
        self.cwd = cwd
        worktreePath = value["worktreePath"].string
        running = value["status"] == "running" || value["status"] == "starting"
        pid = value["pid"].int
    }

    static func number(_ id: String) -> Int? {
        let parts = id.split(separator: "-", maxSplits: 2)
        guard parts.count >= 2, parts[0] == "term" || parts[0] == "terminal" else { return nil }
        return Int(parts[1])
    }

    func startingFolder(in checkout: String) -> String {
        if let relative = CheckoutPath.clipboardPaths(cwd, in: checkout)?.relative {
            return "./" + relative
        }
        return CheckoutPath.menuPath(cwd)
    }
}

struct DiagnosticColumn {
    let number: Int
    let identifier: String?

    init?(_ value: Substring?, message: Substring) {
        guard let value, let position = Int32(value), position > 0 else { return nil }
        number = Int(position)
        let missing = message.prefixMatch(of: #/:\s+(?:fatal )?error:\s+(?:cannot find (?:type )?|use of undeclared identifier )'([_\p{XID_Start}]\p{XID_Continue}*)'/#)
        identifier = missing.map { String($0.1) }
    }

    func selection(in line: String, countsBytes: Bool) -> NSRange {
        // Swift and Clang count UTF-8 bytes, Rust counts scalars, and UIKit uses UTF-16.
        var remaining = number - 1
        var start = line.startIndex
        while remaining > 0, start < line.endIndex {
            let character = line[start]
            let width = countsBytes ? character.utf8.count : character.unicodeScalars.count
            guard width <= remaining else { break }
            remaining -= width
            line.formIndex(after: &start)
        }
        let caret = NSRange(start..<start, in: line)
        // A stale diagnostic must never select part of a new name for replacement.
        guard remaining == 0, let identifier, line[start...].utf8.starts(with: identifier.utf8),
              let end = String.Index(line.utf8.index(start, offsetBy: identifier.utf8.count), within: line) else { return caret }
        let adjacent = [line[..<start].unicodeScalars.last, line[end...].unicodeScalars.first]
        if adjacent.contains(where: { $0?.properties.isXIDContinue == true || $0 == "$" }) { return caret }
        return NSRange(start..<end, in: line)
    }
}

struct TerminalLocation {
    let path: String
    let line: Int
    let absolute: Bool
    let column: DiagnosticColumn?

    // A prompt reports the shell's current folder, which can differ from the folder
    // that produced an older diagnostic. Only use it to order files returned by the host.
    enum FolderHint: Equatable {
        case checkout, nested(String), unknown

        init(_ value: String?, in checkout: String) {
            guard let value else { self = .unknown; return }
            let path: String
            if value.hasPrefix("file://") {
                // Some shells mix literal spaces and escapes in an OSC 7 URL.
                guard let start = value.dropFirst("file://".count).firstIndex(of: "/"),
                      !value.contains("?"), !value.contains("#"),
                      let decoded = value[start...].removingPercentEncoding else { self = .unknown; return }
                path = decoded
            } else { path = value }
            guard TerminalInput.canInsert(path), let root = CheckoutPath.root(checkout),
                  let current = CheckoutPath.root(path) else { self = .unknown; return }
            if current.utf8.elementsEqual(root.utf8) { self = .checkout }
            else if let relative = CheckoutPath.clipboardPaths(current, in: root)?.relative {
                self = .nested(relative.replacingOccurrences(of: "\\", with: "/"))
            } else { self = .unknown }
        }
    }

    static func parse(_ row: Substring, root: String) -> (Self, Range<String.Index>)? {
        guard row.utf8.contains(UInt8(ascii: ":")) else { return nil }
        var source = row.drop(while: { $0 == " " || $0 == "\t" })
        let rust = source.hasPrefix("--> ")
        let include = source.hasPrefix("In file included from ")
        let continuation = source.hasPrefix("from ") && (source.startIndex != row.startIndex || source.last == ",")
        if rust { source = source.trimmingPrefix("--> ") }
        if include { source = source.trimmingPrefix("In file included from ") }
        if continuation { source = source.trimmingPrefix("from ") }
        let start = source.startIndex
        let absolute = source.utf8.starts(with: root.utf8)
        if absolute {
            guard let end = String.Index(source.utf8.index(start, offsetBy: root.utf8.count), within: source) else { return nil }
            source = source[end...]
        }
        if source.hasPrefix("./") { source = source.dropFirst(2) }
        guard let colon = source.utf8.firstIndex(of: UInt8(ascii: ":")),
              source.utf8[..<colon].contains(UInt8(ascii: ".")),
              let match = source.prefixMatch(of: #/([^:]+):([0-9]+)(?::([0-9]+))?/#),
              let line = Int32(match.2), line > 0 else { return nil }
        let tail = source[match.range.upperBound...]
        if rust {
            guard match.3 != nil, tail.allSatisfy(\.isWhitespace) else { return nil }
        } else if (include || continuation) && tail.first == "," {
            guard tail.dropFirst().allSatisfy(\.isWhitespace) else { return nil }
        } else {
            guard tail.first == ":", tail.dropFirst().first?.isWhitespace != false else { return nil }
        }
        let file = String(match.1)
        // Don't treat a shell prompt and the command after it as a relative filename.
        if !absolute && file.contains(#/(?:^| )[$%#>] /#) { return nil }
        guard isFilePath(file), !(file as NSString).pathExtension.isEmpty else { return nil }
        let location = Self(path: file, line: Int(line), absolute: absolute, column: DiagnosticColumn(match.3, message: tail))
        return (location, start..<match.range.upperBound)
    }

    static func visible(in text: String, cwd: String) -> [Self] {
        let root = cwd.hasSuffix("/") ? cwd : cwd + "/"
        var result: [Self] = []
        // A rerun can report a different missing name at the same position.
        for row in text.split(whereSeparator: \.isNewline).reversed() {
            guard let (location, _) = parse(row, root: root) else { continue }
            if result.contains(where: {
                $0.line == location.line && $0.column?.number == location.column?.number &&
                    $0.absolute == location.absolute && $0.path.utf8.elementsEqual(location.path.utf8)
            }) { continue }
            result.append(location)
            if result.count == 6 { break }
        }
        return result.reversed()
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
        let used = Set(tabs.compactMap { TerminalTab.number($0.id) })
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
        return text.unicodeScalars.allSatisfy(visible)
    }

    // Saved scripts use the same history prefix and final Return as mobile.
    // Keep all lines in one conditional write. Other controls could send terminal keys.
    static func script(_ command: String) -> String? {
        let text = command.replacingOccurrences(of: "\r\n", with: "\n")
        guard text.utf16.count + 2 <= limit, text.utf8.contains(where: { $0 != 32 && $0 != 10 }),
              text.unicodeScalars.allSatisfy({ $0 == "\n" || visible($0) }) else { return nil }
        return " " + text + "\r"
    }

    private static func visible(_ scalar: UnicodeScalar) -> Bool {
        if scalar == " " { return true }
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .spaceSeparator,
             .privateUse, .unassigned, .surrogate:
            return false
        default:
            return !scalar.properties.isDefaultIgnorableCodePoint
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

    // The first input in a new script terminal is a single guarded write. Never split or replay it.
    func writeScript(_ script: TerminalScript, checkout: JSON) async throws {
        guard checksProcess, let text = script.input else { throw RPCSubscription.changed }
        var request = target
        request["expectedCheckout"] = checkout
        request["data"] = .string(text)
        _ = try await rpc.call("terminal.write", request, whileActive: subscription)
    }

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
