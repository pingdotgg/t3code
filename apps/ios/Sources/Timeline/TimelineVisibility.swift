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

    var isPreparationStep: Bool { raw["type"] == "command_execution" && raw["input"] == "Preparing workspace" }
    var isPreparationFailure: Bool { raw["type"] == "error" && raw["failure"]["code"] == "workspace_preparation_failed" }

    // Setup and Stop need these records for retry and steering. Only the current
    // result belongs in chat and Find, even after a retry reuses the same run.
    var isControlItem: Bool {
        if kind == .tool { return isPreparationStep }
        guard kind == .system else { return false }
        if raw["type"] == "run_interrupt_request" { return true }
        return status == "cancelled" && (isPreparationFailure || raw["type"] == "run_interrupt_result")
    }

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
    var activeRun: String?
    private var lastReplies: [String: String] = [:]
    private var runlessAnswers = Set<String>()
    private var runlessReply: String?

    init(_ mode: ToolVisibility = .showAll, items: [TimelineItem] = [], activeRun: String? = nil, revealed: String? = nil) {
        self.mode = mode
        self.revealed = revealed
        self.activeRun = activeRun
        append(items[...])
    }

    // Both Zen and the reply buttons use the last message in a turn. Cached
    // previews and older histories only have the boundaries between prompts.
    mutating func append(_ items: ArraySlice<TimelineItem>) {
        for item in items {
            if item.kind == .user { runlessReply = nil }
            guard item.kind == .assistant, item.raw["type"] != "dynamic_tool" else { continue }
            if let run = item.runId {
                lastReplies[run] = item.id
            } else {
                if let runlessReply { runlessAnswers.remove(runlessReply) }
                runlessAnswers.insert(item.id)
                runlessReply = item.id
            }
        }
    }

    func isLastReply(_ item: TimelineItem) -> Bool {
        guard item.kind == .assistant else { return false }
        if let run = item.runId { return run != activeRun && lastReplies[run] == item.id }
        return runlessAnswers.contains(item.id)
    }

    func includes(_ item: TimelineItem) -> Bool {
        if item.isControlItem { return false }
        if mode == .showAll || item.id == revealed { return true }
        switch item.displayKind {
        case .ordinary, .finalAnswer: return true
        case .reply: return mode != .zen || isLastReply(item)
        case .progress: return mode != .zen
        case .successfulTool: return false
        case .otherTool: return mode == .hideSuccessful
        }
    }
}
