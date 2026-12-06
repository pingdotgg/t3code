import UIKit

enum ToolVisibility: String, CaseIterable {
    case showAll, hideSuccessful, hideAll, zen

    static let didChange = Notification.Name("toolVisibilityChanged")
    static var current: Self {
        Self(rawValue: UserDefaults.standard.string(forKey: "chat.toolVisibility") ?? "") ?? .showAll
    }

    private var label: String {
        switch self {
        case .showAll: String(localized: "Show all")
        case .hideSuccessful: String(localized: "Hide successful")
        case .hideAll: String(localized: "Hide all")
        case .zen: String(localized: "Zen")
        }
    }

    @MainActor static func settings(_ controller: ReadingSettingsViewController) -> [SettingsList.Section] {
        let selection = current
        let choices = allCases.map { mode in
            UIAction(title: mode.label, state: mode == selection ? .on : .off) { [weak controller] _ in
                guard mode != current else { return }
                UserDefaults.standard.set(mode.rawValue, forKey: "chat.toolVisibility")
                NotificationCenter.default.post(name: didChange, object: nil)
                controller?.rebuild()
            }
        }
        return [.init(nil, [
            .init(String(localized: "Tool calls in chat"), accessory: .menu(selection.label, UIMenu(children: choices)))
        ], footer: String(localized: "Zen hides intermediate replies. Approvals, questions and errors stay visible."))]
    }
}

extension TimelineItem {
    enum DisplayKind { case ordinary, successfulTool, otherTool, progress, reply, finalAnswer }

    // The request can already say “Stopped by user” while the run is still active.
    // Keep it for steering and history. Only the result belongs in chat and Find.
    var isInterruptRequest: Bool { kind == .system && raw["type"] == "run_interrupt_request" }

    var displayKind: DisplayKind {
        if kind == .reasoning || raw["type"] == "todo_list" || raw["type"] == "checkpoint" { return .progress }
        if kind == .assistant {
            if raw["type"] == "dynamic_tool" { return .ordinary }
            return raw["phase"] == "final_answer" ? .finalAnswer : .reply
        }
        guard kind == .tool, raw["type"] != "subagent" else { return .ordinary }
        if status == "completed", !isStreaming, (raw["exitCode"].int ?? 0) == 0,
           raw["failure"] == .null, raw["output"]["isError"] != true { return .successfulTool }
        return .otherTool
    }
}

// A tool finishing changes membership only in Hide successful. Zen and Hide all
// can keep their row indices even if several completions arrive in one update.
struct TimelineVisibilityRevision: Equatable, Sendable {
    private var content = 0
    private var toolResults = 0

    mutating func record(from old: TimelineItem.DisplayKind, to new: TimelineItem.DisplayKind) {
        guard old != new else { return }
        switch (old, new) {
        case (.successfulTool, .otherTool), (.otherTool, .successfulTool): toolResults &+= 1
        default: content &+= 1
        }
    }

    func changed(from old: Self, in mode: ToolVisibility) -> Bool {
        switch mode {
        case .showAll: false
        case .hideSuccessful: self != old
        case .hideAll, .zen: content != old.content
        }
    }
}

// Keep source indices intact so Find can reveal a hidden result without copying history.
struct TimelineFilter {
    var mode: ToolVisibility = .showAll
    var revealed: String?
    private var answers = Set<String>()

    init(_ mode: ToolVisibility = .showAll, items: [TimelineItem] = [], activeRun: String? = nil, revealed: String? = nil) {
        self.mode = mode
        self.revealed = revealed
        guard mode == .zen else { return }
        // Some providers omit the phase. Keep their last reply per run, or per prompt for older history.
        var seen = Set<String>()
        var sawRunlessReply = false
        for item in items.reversed() {
            if item.kind == .user { sawRunlessReply = false }
            guard item.kind == .assistant, item.raw["type"] != "dynamic_tool" else { continue }
            let last: Bool
            if let run = item.runId { last = seen.insert(run).inserted && run != activeRun }
            else {
                last = !sawRunlessReply
                sawRunlessReply = true
            }
            if last || item.displayKind == .finalAnswer { answers.insert(item.id) }
        }
    }

    func includes(_ item: TimelineItem) -> Bool {
        if item.isInterruptRequest { return false }
        if mode == .showAll || item.id == revealed { return true }
        switch item.displayKind {
        case .ordinary, .finalAnswer: return true
        case .reply: return mode != .zen || answers.contains(item.id)
        case .progress: return mode != .zen
        case .successfulTool: return false
        case .otherTool: return mode == .hideSuccessful
        }
    }
}
