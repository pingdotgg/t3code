import UIKit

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

@MainActor
extension SidebarTriage {
    static func menu(_ threads: [ThreadSummary], snoozed: Bool,
                     perform: @escaping (Self) -> Void) -> [UIMenuElement] {
        guard !threads.isEmpty else { return [] }
        func action(_ title: String, _ symbol: String, _ operation: SidebarTriage) -> UIAction {
            UIAction(title: title, image: UIImage(systemName: symbol)) { _ in perform(operation) }
        }
        if threads.allSatisfy({ $0.archivedAt != nil }) {
            return [action(String(localized: "Unarchive"), "tray.and.arrow.up", .archive(false))]
        }
        var items: [UIMenuElement] = []
        if threads.contains(where: { !$0.isPinned }) {
            items.append(action(String(localized: "Pin"), "pin", .pin(true)))
        }
        if threads.contains(where: \.isPinned) {
            items.append(action(String(localized: "Unpin"), "pin.slash", .pin(false)))
        }
        if threads.contains(where: \.canMarkUnread) {
            items.append(action(String(localized: "Mark unread"), "envelope.badge", .markUnread))
        }
        if threads.contains(where: \.isUnread) {
            items.append(action(String(localized: "Mark read"), "envelope.open", .markRead))
        }
        if threads.allSatisfy(\.canSnooze) {
            let choices = snoozeOptions.map { action($0.title, "clock", .snooze($0.date)) }
            items.append(UIMenu(title: String(localized: "Snooze"), image: UIImage(systemName: "moon.zzz"), children: choices))
        }
        if snoozed {
            items.append(action(String(localized: "Unsnooze"), "sun.max", .snooze(nil)))
        }
        if threads.contains(where: { !$0.isSettled }) {
            items.append(action(String(localized: "Settle"), "checkmark", .settle(true)))
        }
        if threads.contains(where: \.isSettled) {
            items.append(action(String(localized: "Unsettle"), "arrow.uturn.backward", .settle(false)))
        }
        items.append(action(String(localized: "Archive"), "archivebox", .archive(true)))
        return items
    }

    static var snoozeOptions: [(title: String, date: Date)] {
        let calendar = Calendar.current
        let now = Date()
        let start = calendar.startOfDay(for: now)
        let options: [(String, Date?)] = [
            (String(localized: "In one hour"), now.addingTimeInterval(3600)),
            (String(localized: "Tomorrow morning"), calendar.date(byAdding: DateComponents(day: 1, hour: 9), to: start)),
            (String(localized: "In one week"), calendar.date(byAdding: .day, value: 7, to: now)),
        ]
        return options.compactMap { title, date in date.map { (title, $0) } }
    }

    static func trailing(_ thread: ThreadSummary, perform: @escaping (Self) -> Void) -> UISwipeActionsConfiguration {
        let archive = thread.archivedAt == nil
        let move = UIContextualAction(style: .normal, title: archive ? String(localized: "Archive") : String(localized: "Unarchive")) { _, _, done in
            perform(.archive(archive))
            done(true)
        }
        move.image = UIImage(systemName: archive ? "archivebox" : "tray.and.arrow.up")
        move.backgroundColor = .systemIndigo
        guard archive else { return UISwipeActionsConfiguration(actions: [move]) }
        let settle = UIContextualAction(style: .normal, title: thread.isSettled ? String(localized: "Unsettle") : String(localized: "Settle")) { _, _, done in
            perform(.settle(!thread.isSettled))
            done(true)
        }
        settle.image = UIImage(systemName: thread.isSettled ? "arrow.uturn.backward" : "checkmark")
        settle.backgroundColor = .systemGreen
        return UISwipeActionsConfiguration(actions: [settle, move])
    }

    static func leading(_ thread: ThreadSummary, perform: @escaping (Self) -> Void) -> UISwipeActionsConfiguration {
        func swipe(_ title: String, _ symbol: String, _ color: UIColor, _ action: Self) -> UIContextualAction {
            let item = UIContextualAction(style: .normal, title: title) { _, _, done in
                perform(action)
                done(true)
            }
            item.image = UIImage(systemName: symbol)
            item.backgroundColor = color
            return item
        }
        var actions: [UIContextualAction] = []
        if thread.isUnread {
            actions.append(swipe(String(localized: "Mark read"), "envelope.open", .systemBlue, .markRead))
        } else if thread.canMarkUnread {
            actions.append(swipe(String(localized: "Mark unread"), "envelope.badge", .systemBlue, .markUnread))
        }
        actions.append(thread.isPinned ? swipe(String(localized: "Unpin"), "pin.slash", .systemOrange, .pin(false))
                                       : swipe(String(localized: "Pin"), "pin", .systemOrange, .pin(true)))
        return UISwipeActionsConfiguration(actions: actions)
    }
}

// Commands run in order on their own machine. Undo belongs to the list the user acted in.
@MainActor final class SidebarUndo {
    struct Change {
        let thread: ThreadSummary
        let actions: [SidebarTriage]
    }

    struct Request {
        let id: Int
        let action: SidebarTriage
        let title: String
    }

    private weak var presenter: UIViewController?
    private let changed: () -> Void
    private var sequence = 0
    private var steps: [(request: Request, run: () -> Task<Void, Never>?)] = []
    private var timeout: Task<Void, Never>?
    var title: String? { steps.last?.request.title }

    init(presenter: UIViewController, changed: @escaping () -> Void) {
        self.presenter = presenter
        self.changed = changed
    }

    deinit { timeout?.cancel() }

    var items: [UIBarButtonItem]? {
        guard let id = steps.last?.request.id, let title else { return nil }
        let button = UIBarButtonItem(title: title, primaryAction: UIAction { [weak self] _ in
            guard self?.steps.last?.request.id == id else { return }
            self?.perform()
        })
        return [.flexibleSpace(), button, .flexibleSpace()]
    }

    // Two machines can acknowledge neighboring swipes in either order.
    func begin(_ action: SidebarTriage, machine: String?) -> Request {
        sequence += 1
        let title = machine.map { action.undoTitle + " · " + $0 } ?? action.undoTitle
        return Request(id: sequence, action: action, title: title)
    }

    func append(_ request: Request, run: @escaping () -> Task<Void, Never>?) {
        steps.append((request, run))
        steps.sort { $0.request.id < $1.request.id }
        if steps.count > 10 { steps.removeFirst() }
        update()
    }

    @discardableResult
    func perform() -> Task<Void, Never>? {
        guard let step = steps.popLast() else { return nil }
        update()
        return step.run()
    }

    func clear() {
        steps.removeAll()
        update()
    }

    private func update() {
        timeout?.cancel()
        changed()
        guard !steps.isEmpty else { return }
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(UIAccessibility.isVoiceOverRunning ? 30 : 8)) }
            catch { return }
            self?.clear()
        }
    }

    func report(_ failures: [String]) {
        guard let first = failures.first, let presenter else { return }
        let alert = UIAlertController(title: String(localized: "Could not update threads (\(failures.count))"),
                                      message: first, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        (presenter.splitViewController ?? presenter).frontController.present(alert, animated: true)
    }
}
