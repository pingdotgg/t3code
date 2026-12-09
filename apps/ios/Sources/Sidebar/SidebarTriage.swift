import UIKit

private extension ThreadSummary {
    var canArchive: Bool {
        switch status {
        case "preparing", "starting", "running": false
        case "queued": activeRunId == nil
        default: true
        }
    }
}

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
            if archived && !thread.canArchive { return [] }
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
        case .markUnread: return thread.canMarkUnread && thread.canArchive ? [.markRead] : []
        }
    }

    // Reordering and streamed text are harmless. Do not let an open menu clear a newer pin or snooze.
    func stillApplies(to rows: [ThreadSummary], from selection: [ThreadSummary]) -> Bool {
        guard rows.count == selection.count else { return false }
        let original = Dictionary(uniqueKeysWithValues: selection.map { ($0.id, $0) })
        let now = Date()
        return rows.allSatisfy { row in
            guard let previous = original[row.id], previous.projectId == row.projectId,
                  previous.archivedAt == row.archivedAt else { return false }
            return inverse(for: previous, now: now) == inverse(for: row, now: now)
        }
    }
}

@MainActor
extension SidebarTriage {
    static func menu(_ threads: [ThreadSummary], catalog: ProviderCatalog?, from presenter: UIViewController,
                     offline: Bool = false, perform: @escaping (Self) -> Void) -> [UIMenuElement] {
        guard !threads.isEmpty else { return [] }
        func action(_ title: String, _ symbol: String, _ operation: SidebarTriage) -> UIAction {
            UIAction(title: title, image: UIImage(systemName: symbol)) { _ in perform(operation) }
        }
        if threads.allSatisfy({ $0.archivedAt != nil }) {
            return [action(String(localized: "Unarchive"), "tray.and.arrow.up", .archive(false))]
        }
        var items: [UIMenuElement] = []
        if !offline {
            if threads.contains(where: { !$0.isPinned }) {
                items.append(action(String(localized: "Pin"), "pin", .pin(true)))
            }
            if threads.contains(where: \.isPinned) {
                items.append(action(String(localized: "Unpin"), "pin.slash", .pin(false)))
            }
            if threads.contains(where: { $0.canMarkUnread && $0.canArchive }) {
                items.append(action(String(localized: "Mark unread"), "envelope.badge", .markUnread))
            }
            if threads.contains(where: \.isUnread) {
                items.append(action(String(localized: "Mark read"), "envelope.open", .markRead))
            }
        }
        if (catalog != nil || offline), threads.allSatisfy(\.canSnooze) {
            let choices = SidebarSnooze.choices(catalog?.snoozePresets, from: presenter, perform: perform).map { choice in
                UIAction(title: choice.title, image: UIImage(systemName: "clock")) { _ in choice.select() }
            }
            items.append(UIMenu(title: String(localized: "Snooze"), image: UIImage(systemName: "moon.zzz"), children: choices))
        }
        if threads.contains(where: { $0.sidebarState(at: Date()) == .snoozed }) {
            items.append(action(String(localized: "Wake now"), "sun.max", .snooze(nil)))
        }
        if threads.contains(where: { !$0.isSettled }) {
            items.append(action(String(localized: "Settle"), "checkmark", .settle(true)))
        }
        if threads.contains(where: \.isSettled) {
            items.append(action(String(localized: "Unsettle"), "arrow.uturn.backward", .settle(false)))
        }
        if !offline && threads.contains(where: \.canArchive) {
            items.append(action(String(localized: "Archive"), "archivebox", .archive(true)))
        }
        return items
    }

    private static func swipe(_ title: String, _ symbol: String, _ color: UIColor, _ action: Self, perform: @escaping (Self) -> Void) -> UIContextualAction {
        let item = UIContextualAction(style: .normal, title: title) { _, _, done in
            perform(action)
            done(true)
        }
        item.image = UIImage(systemName: symbol)
        item.backgroundColor = color
        return item
    }

    static func trailing(_ thread: ThreadSummary, catalog: ProviderCatalog?, from presenter: UITableViewController,
                         offline: Bool = false, perform: @escaping (Self) -> Void) -> UISwipeActionsConfiguration {
        if thread.archivedAt != nil {
            return .init(actions: [swipe(String(localized: "Unarchive"), "tray.and.arrow.up", .systemIndigo, .archive(false), perform: perform)])
        }
        if thread.sidebarState(at: Date()) == .snoozed {
            return .init(actions: [swipe(String(localized: "Wake now"), "sun.max", .systemPurple, .snooze(nil), perform: perform)])
        }
        let settle = thread.isSettled
            ? swipe(String(localized: "Unsettle"), "arrow.uturn.backward", .systemGreen, .settle(false), perform: perform)
            : swipe(String(localized: "Settle"), "checkmark", .systemGreen, .settle(true), perform: perform)
        guard thread.canSnooze, catalog != nil || offline else { return .init(actions: [settle]) }
        let title = String(localized: "Snooze")
        let snooze = UIContextualAction(style: .normal, title: title) { [weak presenter, presets = catalog?.snoozePresets] _, view, done in
            guard let presenter else { done(false); return }
            let sheet = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
            for choice in SidebarSnooze.choices(presets, from: presenter, perform: perform) {
                sheet.addAction(UIAlertAction(title: choice.title, style: .default) { _ in choice.select() })
            }
            sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            sheet.popoverPresentationController?.sourceView = presenter.tableView
            sheet.popoverPresentationController?.sourceRect = view.convert(view.bounds, to: presenter.tableView)
            done(true)
            presenter.present(sheet, animated: true)
        }
        snooze.image = UIImage(systemName: "moon.zzz")
        snooze.backgroundColor = .systemPurple
        return .init(actions: [settle, snooze])
    }

    static func leading(_ thread: ThreadSummary, perform: @escaping (Self) -> Void) -> UISwipeActionsConfiguration {
        var actions: [UIContextualAction] = []
        if thread.isUnread {
            actions.append(swipe(String(localized: "Mark read"), "envelope.open", .systemBlue, .markRead, perform: perform))
        } else if thread.canMarkUnread && thread.canArchive {
            actions.append(swipe(String(localized: "Mark unread"), "envelope.badge", .systemBlue, .markUnread, perform: perform))
        }
        actions.append(thread.isPinned ? swipe(String(localized: "Unpin"), "pin.slash", .systemOrange, .pin(false), perform: perform)
                                       : swipe(String(localized: "Pin"), "pin", .systemOrange, .pin(true), perform: perform))
        return UISwipeActionsConfiguration(actions: actions)
    }
}

// Commands run in order on their own machine. Undo belongs to the list the user acted in.
@MainActor final class SidebarUndo {
    struct Change {
        let thread: ThreadSummary
        let actions: [SidebarTriage]
    }

    final class Request {
        let id: Int
        let action: SidebarTriage
        let title: String
        fileprivate(set) var undone = false

        init(id: Int, action: SidebarTriage, title: String) {
            self.id = id
            self.action = action
            self.title = title
        }
    }

    private weak var presenter: UIViewController?
    private let changed: () -> Void
    private var sequence = 0
    private var steps: [(request: Request, actions: [UUID: () -> Task<Void, Never>?])] = []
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

    // A bulk action shares one request. A slower machine may confirm after Undo.
    @discardableResult
    func append(_ request: Request, run: @escaping () -> Task<Void, Never>?) -> () -> Void {
        let key = UUID()
        if let index = steps.firstIndex(where: { $0.request === request }) {
            steps[index].actions[key] = run
        } else {
            steps.append((request, [key: run]))
            steps.sort { $0.request.id < $1.request.id }
            if steps.count > 10 { steps.removeFirst() }
            update()
        }
        return { [weak self, weak request] in
            guard let self, let index = steps.firstIndex(where: { $0.request === request }) else { return }
            steps[index].actions[key] = nil
            if steps[index].actions.isEmpty {
                steps.remove(at: index)
                update()
            }
        }
    }

    @discardableResult
    func perform() -> Task<Void, Never>? {
        guard let step = steps.popLast() else { return nil }
        step.request.undone = true
        update()
        let tasks = step.actions.values.compactMap { $0() }
        if tasks.count < 2 { return tasks.first }
        return Task { for task in tasks { await task.value } }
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
