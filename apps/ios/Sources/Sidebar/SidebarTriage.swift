import Foundation

enum SidebarTriage: Equatable, Sendable {
    case archive(Bool), settle(Bool), snooze(Date?), pin(Bool), markRead, markUnread

    var undoTitle: String {
        switch self {
        case .archive(true): String(localized: "Undo archive")
        case .archive(false): String(localized: "Undo unarchive")
        case .settle(true): String(localized: "Undo settle")
        case .settle(false): String(localized: "Undo unsettle")
        case .snooze(.some): String(localized: "Undo snooze")
        case .snooze(nil): String(localized: "Undo unsnooze")
        case .pin(true): String(localized: "Undo pin")
        case .pin(false): String(localized: "Undo unpin")
        case .markRead: String(localized: "Undo mark read")
        case .markUnread: String(localized: "Undo mark unread")
        }
    }

    func inverse(for thread: ThreadSummary, now: Date) -> [Self] {
        let snooze = thread.snoozedUntil.flatMap { $0 > now ? $0 : nil }
        let restoreSnooze: [Self] = snooze.map { [.snooze($0)] } ?? []
        switch self {
        case .archive(let archived):
            return archived == (thread.archivedAt != nil) ? [] : [.archive(!archived)]
        case .settle(let settled):
            guard settled != thread.isSettled else { return [] }
            if !settled { return [.settle(true)] }
            return [.settle(false)] + (thread.isPinned ? [.pin(true)] : []) + restoreSnooze
        case .snooze(let until):
            guard until != snooze, until == nil || thread.canSnooze else { return [] }
            return [.snooze(snooze)]
        case .pin(let pinned):
            guard pinned != thread.isPinned else { return [] }
            return [.pin(!pinned)] + (thread.isSettled ? [.settle(true)] : []) + restoreSnooze
        case .markRead: return thread.isUnread ? [.markUnread] : []
        case .markUnread: return thread.canMarkUnread ? [.markRead] : []
        }
    }
}

struct SidebarUndo {
    struct Change {
        let thread: ThreadSummary
        let actions: [SidebarTriage]
    }

    let title: String
    let changes: [Change]
}
