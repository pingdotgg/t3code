// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import Foundation
import SwiftUI

/// What the host last told the island to show. The host owns every decision
/// (which state leads, which count is shown, which rows fit); the island only
/// draws it, so the logic stays in the tested TypeScript side.
struct NotchIslandSnapshot: Decodable, Equatable {
    enum Lead: String, Decodable {
        case needsYou = "needs-you"
        case working
        case failed
        case finished
        case idle
    }

    /// Matches the sidebar's status pills.
    enum RowState: String, Decodable {
        case approval
        case input
        case plan
        case working
        case done
        case failed
        case idle

        var needsYou: Bool { self == .approval || self == .input || self == .plan }

        /// The section a row sits under, in the order sections are shown.
        var group: Int {
            switch self {
            case .approval, .input, .plan: 0
            case .working: 1
            case .failed: 2
            case .done: 3
            case .idle: 4
            }
        }
    }

    struct Row: Decodable, Equatable, Identifiable {
        let threadId: String
        let attentionId: String?
        let title: String
        let project: String?
        let provider: String?
        let state: RowState
        let depth: Int?
        let subagentState: RowState?
        let hasMoreSubagents: Bool?
        let subagents: [Row]?

        var id: String { threadId }
        var group: Int { min(state.group, subagentState?.group ?? state.group) }
    }

    var attentionRows: [Row] {
        guard needsYou > 0 else { return [] }
        return rows.flatMap { [$0] + ($0.subagents ?? []) }.filter { $0.state.needsYou }
    }

    let lead: Lead
    /// The number on the closed island; zero shows none.
    let count: Int
    let needsYou: Int
    let working: Int
    let done: Int
    let failed: Int
    let rows: [Row]
    let mediaControls: Bool?
    let sony: NotchIslandSony?

    static let idle = NotchIslandSnapshot(
        lead: .idle, count: 0, needsYou: 0, working: 0, done: 0, failed: 0, rows: []
    )

    init(lead: Lead, count: Int, needsYou: Int, working: Int, done: Int, failed: Int, rows: [Row]) {
        self.lead = lead
        self.count = count
        self.needsYou = needsYou
        self.working = working
        self.done = done
        self.failed = failed
        self.rows = rows
        mediaControls = nil
        sony = nil
    }

    private enum CodingKeys: String, CodingKey {
        case lead, count, needsYou, working, done, failed, rows, mediaControls, sony
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        lead = try container.decode(Lead.self, forKey: .lead)
        count = try container.decode(Int.self, forKey: .count)
        needsYou = try container.decodeIfPresent(Int.self, forKey: .needsYou) ?? 0
        working = try container.decodeIfPresent(Int.self, forKey: .working) ?? 0
        done = try container.decodeIfPresent(Int.self, forKey: .done) ?? 0
        failed = try container.decodeIfPresent(Int.self, forKey: .failed) ?? 0
        rows = Array(try container.decode([Row].self, forKey: .rows).prefix(NotchIslandGeometry.maxRows))
        mediaControls = try container.decodeIfPresent(Bool.self, forKey: .mediaControls)
        sony = try container.decodeIfPresent(NotchIslandSony.self, forKey: .sony)
    }
}

/// One chat's live transcript, as the host mirrors it from the app. The host
/// caps how many items and how much text it sends.
struct NotchIslandChat: Decodable, Equatable {
    enum DispatchMode: String { case start, queue, steer }

    struct SendResult: Decodable, Equatable {
        let requestId: String
        let accepted: Bool
    }

    struct Item: Decodable, Equatable, Identifiable {
        enum Kind: String, Decodable {
            case user
            case assistant
            case narration
            case tool
            case group
            case turn
            case more
            case note
            case working
            case detail

            /// Lines of work stack tightly; everything else gets air.
            var isWorkLine: Bool {
                switch self {
                case .tool, .group, .more, .working, .detail: true
                case .user, .assistant, .narration, .turn, .note: false
                }
            }
        }

        let id: String
        let kind: Kind
        let text: String
        /// A line of work's glyph, as a key into the island's icons.
        var icon: String? = nil
        var failure: String? = nil
        var running: String? = nil
        var added: Int? = nil
        var removed: Int? = nil
        var open: Bool? = nil
        var nested: Bool? = nil
        var startedAt: Double? = nil
        var rule: Bool? = nil
        var shimmer: Bool? = nil
        var detail: Detail? = nil
    }

    /// How to draw one block of an opened tool call.
    struct Detail: Decodable, Equatable {
        enum Format: String, Decodable { case code, diff, fields, files, text }
        enum Tone: String, Decodable { case error, added, removed }

        let format: Format
        var title: String? = nil
        var header: String? = nil
        var tone: Tone? = nil
        var badge: String? = nil
        var warning: String? = nil
    }

    struct UserInput: Decodable, Equatable {
        struct Question: Decodable, Equatable, Identifiable {
            struct Choice: Decodable, Equatable {
                let label: String
                let description: String
                let value: String
            }

            let id: String
            let question: String
            let multiSelect: Bool
            let allowsEmpty: Bool
            let minSelections: Int
            let options: [Choice]
        }

        let requestId: String
        let questions: [Question]
    }

    /// What the agent is waiting on, answered with Allow or Deny.
    struct Approval: Decodable, Equatable {
        let requestId: String
        let summary: String
        let detail: String?
    }

    let threadId: String
    let title: String
    let project: String?
    let provider: String?
    let state: NotchIslandSnapshot.RowState?
    let working: Bool
    let canOperate: Bool
    let steerRunId: String?
    let sendResult: SendResult?
    let answerResult: SendResult?
    let userInput: UserInput?
    let items: [Item]
    let approval: Approval?
}

@MainActor
final class NotchIslandDraft: ObservableObject {
    @Published var text = "" {
        didSet { if failed { failed = false } }
    }
    @Published private(set) var sending = false
    @Published private(set) var failed = false
    private var submitted: (id: String, text: String)?

    func beginSend() -> String? {
        guard !sending else { return nil }
        let id = UUID().uuidString
        submitted = (id, text)
        failed = false
        sending = true
        // A lost IPC reply must not leave the field locked. A late receipt can still settle it.
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in
            guard let self, self.submitted?.id == id else { return }
            self.sending = false
            self.failed = true
        }
        return id
    }

    func resolve(_ result: NotchIslandChat.SendResult) {
        guard let submitted, result.requestId == submitted.id else { return }
        self.submitted = nil
        sending = false
        failed = !result.accepted
        if result.accepted && text == submitted.text { text = "" }
    }
}

/// Visible text, already localized by the host. Missing keys keep English.
struct NotchIslandLabels: Decodable, Equatable {
    var empty = "No active chats"
    var openApp = "Open AK Code"
    var needYou = "need you"
    var working = "working"
    var approval = "Pending approval"
    var input = "Awaiting input"
    var plan = "Plan ready"
    var stateWorking = "Working"
    var completed = "Completed"
    var stateFailed = "Failed"
    var review = "Review"
    /// Section labels, as the Inbox names them.
    var needsYouTitle = "Needs you"
    var readyForReview = "Ready for review"
    /// The chat opened from the island.
    var chats = "Chats"
    var subagents = "Subagents"
    var idle = "Idle"
    var reply = "Reply…"
    var queue = "Queue"
    var steer = "Steer"
    var sendFailed = "Failed to send message."
    var allow = "Allow"
    var deny = "Deny"
    var popOut = "Pop out"
    var loadingChat = "Loading chat"
    var send = "Send"
    var stop = "Stop"
    var mediaIdle = "Now Playing"
    var mediaPosition = "Playback position"
    var mediaPermission = "Allow AK Code in Accessibility"
    var mediaPrevious = "Previous track"
    var mediaNext = "Next track"
    var mediaPlay = "Play"
    var mediaPause = "Pause"
    var mediaToggle = "Play or pause"
    var mediaMute = "Mute"
    var mediaUnmute = "Unmute"
    var mediaVolume = "System volume"
    var mediaFixedVolume = "Adjust volume on the output device"

    static let fallback = NotchIslandLabels()

    init() {}

    private enum CodingKeys: String, CodingKey {
        case mediaMute, mediaUnmute
        case mediaIdle, mediaPosition, mediaPermission, mediaPrevious, mediaNext, mediaPlay, mediaPause, mediaToggle, mediaVolume, mediaFixedVolume
        case empty, openApp, needYou, working, approval, input, plan
        case stateWorking, completed, stateFailed, review, needsYouTitle, readyForReview
        case chats, reply, queue, steer, sendFailed, allow, deny, popOut, loadingChat, send, stop
        case subagents, idle
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        func read(_ key: CodingKeys, _ fallback: String) throws -> String {
            try container.decodeIfPresent(String.self, forKey: key) ?? fallback
        }
        let base = NotchIslandLabels()
        empty = try read(.empty, base.empty)
        openApp = try read(.openApp, base.openApp)
        needYou = try read(.needYou, base.needYou)
        working = try read(.working, base.working)
        approval = try read(.approval, base.approval)
        input = try read(.input, base.input)
        plan = try read(.plan, base.plan)
        stateWorking = try read(.stateWorking, base.stateWorking)
        completed = try read(.completed, base.completed)
        stateFailed = try read(.stateFailed, base.stateFailed)
        review = try read(.review, base.review)
        needsYouTitle = try read(.needsYouTitle, base.needsYouTitle)
        readyForReview = try read(.readyForReview, base.readyForReview)
        chats = try read(.chats, base.chats)
        subagents = try read(.subagents, base.subagents)
        idle = try read(.idle, base.idle)
        reply = try read(.reply, base.reply)
        queue = try read(.queue, base.queue)
        steer = try read(.steer, base.steer)
        sendFailed = try read(.sendFailed, base.sendFailed)
        allow = try read(.allow, base.allow)
        deny = try read(.deny, base.deny)
        popOut = try read(.popOut, base.popOut)
        loadingChat = try read(.loadingChat, base.loadingChat)
        send = try read(.send, base.send)
        stop = try read(.stop, base.stop)
        mediaIdle = try read(.mediaIdle, base.mediaIdle)
        mediaPosition = try read(.mediaPosition, base.mediaPosition)
        mediaPermission = try read(.mediaPermission, base.mediaPermission)
        mediaPrevious = try read(.mediaPrevious, base.mediaPrevious)
        mediaNext = try read(.mediaNext, base.mediaNext)
        mediaPlay = try read(.mediaPlay, base.mediaPlay)
        mediaPause = try read(.mediaPause, base.mediaPause)
        mediaToggle = try read(.mediaToggle, base.mediaToggle)
        mediaMute = try read(.mediaMute, base.mediaMute)
        mediaUnmute = try read(.mediaUnmute, base.mediaUnmute)
        mediaVolume = try read(.mediaVolume, base.mediaVolume)
        mediaFixedVolume = try read(.mediaFixedVolume, base.mediaFixedVolume)
    }

    func status(_ state: NotchIslandSnapshot.RowState) -> String {
        switch state {
        case .approval: approval
        case .input: input
        case .plan: plan
        case .working: stateWorking
        case .done: completed
        case .failed: stateFailed
        case .idle: idle
        }
    }
}

@available(macOS 13.0, *)
@MainActor
final class NotchIslandModel: ObservableObject {
    @Published var snapshot = NotchIslandSnapshot.idle
    @Published var labels = NotchIslandLabels.fallback
    /// Provider glyphs the host sent, rendered from the app's own SVG markup.
    @Published var icons: [String: NSImage] = [:]
    @Published var isExpanded = false
    @Published var isSuppressed = false
    @Published var placementKind: NotchIslandPlacementKind = .notch
    @Published var notchSize = CGSize(width: NotchIslandGeometry.pillBodyWidth, height: 24)
    @Published var reduceMotion = false
    /// The chat open inside the island, if any.
    @Published var chatThreadId: String? {
        didSet {
            if let oldValue, oldValue != chatThreadId, drafts[oldValue]?.text.isEmpty == true {
                drafts.removeValue(forKey: oldValue)
            }
        }
    }
    private var drafts: [String: NotchIslandDraft] = [:]

    func draft(for threadId: String) -> NotchIslandDraft {
        if let draft = drafts[threadId] { return draft }
        let draft = NotchIslandDraft()
        drafts[threadId] = draft
        return draft
    }

    @Published var alertThreadId: String?
    var alertRow: NotchIslandSnapshot.Row? {
        guard let alertThreadId else { return nil }
        return snapshot.attentionRows.first { $0.id == alertThreadId }
    }

    @Published var expandedParentId: String?
    /// The open chat's transcript; nil until the host sends it.
    @Published var chat: NotchIslandChat?

    // The host orders families by priority. A child can be the only active
    // thread in a family, even when its parent has already finished.
    var leadRow: NotchIslandSnapshot.Row? {
        guard let first = snapshot.rows.first else { return nil }
        if first.state.group == first.group { return first }
        return first.subagents?.first { $0.state.group == first.group } ?? first
    }

    var idleAudioLabel: String? {
        guard snapshot.lead == .idle, snapshot.rows.isEmpty else { return nil }
        if showingSony { return snapshot.sony?.title }
        if snapshot.mediaControls == true { return labels.mediaIdle }
        return snapshot.sony?.setup?.find
    }

    func openLead() {
        guard !isChatDocked, !isSuppressed else { return }
        if let row = leadRow { onOpenChat(row.id) }
        else { onExpand() }
    }

    var onExpand: () -> Void = {}
    var onOpenThread: (String) -> Void = { _ in }
    var onOpenChat: (String) -> Void = { _ in }
    var onToggleSubagents: (String) -> Void = { _ in }
    var onOpenApp: () -> Void = {}
    enum MediaMode { case automatic, mac, picker, address }
    @Published var mediaMode: MediaMode = .automatic
    var onMediaMode: (MediaMode) -> Void = { _ in }
    var showingSony: Bool {
        guard let sony = snapshot.sony else { return false }
        switch mediaMode {
        case .picker, .address: return sony.setup != nil
        case .automatic, .mac:
            return sony.pinned && sony.expectedAddress != nil && (mediaMode != .mac || snapshot.mediaControls != true)
        }
    }
    var onSony: (NotchIslandSony, String, String?) -> Void = { _, _, _ in }
    var onCloseChat: () -> Void = {}
    var onShowChatList: () -> Void = {}
    var onPopOutChat: () -> Void = {}
    var onSendChat: (NotchIslandChat, NotchIslandChat.DispatchMode) -> Void = { _, _ in }
    var onAnswer: (String, NotchIslandChat.UserInput, [String: [String]], String) -> Void = { _, _, _, _ in }
    var onResolveApproval: (_ requestId: String, _ allow: Bool) -> Void = { _, _ in }
    var onStopChat: (String) -> Void = { _ in }
    var onToggleItem: (_ itemId: String, _ open: Bool) -> Void = { _, _ in }

    var isChatDocked: Bool { chatThreadId != nil }

    var expandedParent: NotchIslandSnapshot.Row? {
        guard let expandedParentId else { return nil }
        return snapshot.rows.first { $0.id == expandedParentId && $0.subagents?.isEmpty == false }
    }

    var chatFamily: NotchIslandSnapshot.Row? {
        guard let chatThreadId else { return nil }
        return snapshot.rows.first { row in
            row.id == chatThreadId || row.subagents?.contains { $0.id == chatThreadId } == true
        }
    }

    /// The open chat's row in the list, which names it before its transcript arrives.
    var chatRow: NotchIslandSnapshot.Row? {
        guard let family = chatFamily else { return nil }
        return family.id == chatThreadId ? family : family.subagents?.first { $0.id == chatThreadId }
    }

    var presence: NotchIslandPresence {
        NotchIslandGeometry.presence(
            kind: placementKind,
            hasActivity: snapshot.lead != .idle || snapshot.mediaControls == true || snapshot.sony != nil,
            isExpanded: isExpanded,
            isSuppressed: isSuppressed,
            isChatDocked: isChatDocked,
            hasAlert: alertThreadId != nil
        )
    }

    var islandSize: CGSize {
        NotchIslandGeometry.islandSize(for: presence, notch: notchSize, list: listShape)
    }

    var listShape: NotchIslandListShape {
        let rows = snapshot.rows
        return NotchIslandListShape(
            rows: rows.count,
            sections: Set(rows.map(\.group)).count,
            subagents: expandedParent?.subagents?.count ?? 0,
            mediaControls: snapshot.mediaControls == true || showingSony,
            sonyControls: snapshot.sony != nil
        )
    }

    func icon(for row: NotchIslandSnapshot.Row) -> NSImage? {
        row.provider.flatMap { icons[$0] }
    }

    func icon(provider: String?) -> NSImage? {
        provider.flatMap { icons[$0] }
    }
}
