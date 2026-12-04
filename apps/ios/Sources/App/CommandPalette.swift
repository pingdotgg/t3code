import UIKit

enum WorkspaceAction: String, CaseIterable, Sendable {
    case newThread, newProject, search, find, messages, files, changes, terminal, browser, devices, agents, copyLink
    case pulls, issues, triage, workflows, schedules, usage, openLink, sharedItems, sidebar, machines, nextMachine, settings

    var label: (title: String, symbol: String) {
        switch self {
        case .newThread: (String(localized: "New thread"), "square.and.pencil")
        case .newProject: (String(localized: "Add project"), "folder.badge.plus")
        case .search: (String(localized: "Search threads"), "magnifyingglass")
        case .find: (String(localized: "Find in thread"), "text.magnifyingglass")
        case .messages: (String(localized: "Your messages"), "list.bullet")
        case .files: (String(localized: "Files"), "folder")
        case .changes: (String(localized: "Changes"), "plus.forwardslash.minus")
        case .terminal: (String(localized: "Terminal"), "terminal")
        case .browser: (String(localized: "Browser"), "safari")
        case .devices: (String(localized: "Devices"), "iphone.gen3")
        case .agents: (String(localized: "Agents"), "person.2")
        case .copyLink: (String(localized: "Copy thread link"), "link")
        case .pulls: (String(localized: "Pull requests"), "arrow.triangle.pull")
        case .issues: (String(localized: "Issues"), "circle.circle")
        case .triage: (String(localized: "Triage an issue"), "stethoscope")
        case .workflows: (String(localized: "Workflows"), "point.3.connected.trianglepath.dotted")
        case .schedules: (String(localized: "Scheduled tasks"), "calendar.badge.clock")
        case .usage: (String(localized: "Usage"), "chart.bar")
        case .openLink: (String(localized: "Open T3 Code link"), "link.badge.plus")
        case .sharedItems: (String(localized: "Shared items"), "tray")
        case .sidebar: (String(localized: "Toggle sidebar"), "sidebar.left")
        case .machines: (String(localized: "All machines"), "network")
        case .nextMachine: (String(localized: "Next machine"), "desktopcomputer")
        case .settings: (String(localized: "Settings"), "gear")
        }
    }

    var shortcut: (String, UIKeyModifierFlags)? {
        switch self {
        case .newThread: ("n", .command)
        case .search, .find: ("f", .command)
        case .messages: ("j", .command)
        case .files: ("f", [.command, .shift])
        case .terminal: ("t", [.command, .shift])
        case .changes: ("r", [.command, .shift])
        case .copyLink: ("c", [.command, .shift])
        case .sidebar: ("\\", .command)
        case .machines: ("m", [.command, .control])
        case .nextMachine: ("h", [.command, .shift])
        case .settings: (",", .command)
        default: nil
        }
    }
}

struct PaletteIndex: Sendable {
    enum Target: Equatable, Sendable {
        case action(WorkspaceAction), project(String), thread(String), machine(String), message(ThreadSummary, String)
    }

    struct Row: Sendable {
        let target: Target
        let title: String
        let detail: String?
        let symbol: String
    }

    private struct Entry: Sendable {
        let row: Row
        let name: String
        let terms: String
        let secondary: Bool
    }

    private var entries: [Entry] = []
    private let choosingDraft: Bool
    private let projectNames: [String: String]
    private let tags: SidebarTags
    private let parents: [ThreadSummary]

    init(actions: [WorkspaceAction], shell: ShellSnapshot, current: String?, machines: [SavedEnvironment],
         tags: SidebarTags = SidebarTags(environmentID: ""), choosingDraft: Bool = false) {
        self.choosingDraft = choosingDraft
        self.tags = tags
        parents = tags.isFiltering ? shell.threads : []
        let hidden = tags.hiddenIDs(in: shell.threads, isCached: shell.isCached)
        projectNames = Dictionary(shell.projects.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
        func add(_ row: Row, extra: String = "", secondary: Bool = false) {
            let name = Self.fold(row.title)
            entries.append(Entry(row: row, name: name, terms: name + " " + Self.fold((row.detail ?? "") + " " + extra),
                                 secondary: secondary))
        }
        for action in actions {
            let label = action.label
            add(Row(target: .action(action), title: label.title, detail: nil, symbol: label.symbol))
        }
        for machine in machines {
            add(Row(target: .machine(machine.id), title: machine.name, detail: machine.address, symbol: "desktopcomputer"))
        }
        if choosingDraft || actions.contains(.newThread) {
            for project in shell.projects where project.raw["archivedAt"] == .null {
                let label = String(localized: "New thread")
                add(Row(target: .project(project.id), title: project.title,
                        detail: choosingDraft ? label + " · " + project.workspaceRoot : label,
                        symbol: "folder.badge.plus"), extra: project.workspaceRoot)
            }
        }
        for thread in shell.threads.sorted(by: { ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast) }) {
            if Task.isCancelled { break }
            guard !hidden.contains(thread.id) else { continue }
            if choosingDraft && (thread.archivedAt != nil || thread.isProviderAgent) { continue }
            let date = choosingDraft ? thread.updatedAt?.formatted(date: .abbreviated, time: .shortened) : nil
            let detail = [projectNames[thread.projectId], thread.branch, date].compactMap { $0 }.joined(separator: " · ")
            add(Row(target: .thread(thread.id), title: thread.title, detail: detail,
                    symbol: thread.isRunning ? "waveform" : "bubble.left"), extra: ([thread.id] + thread.sidebarTags.map { "#" + $0 }).joined(separator: " "), secondary: thread.id == current)
        }
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
    }

    func results(_ query: String) -> [Row] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let actionsOnly = trimmed.hasPrefix(">")
        let text = Self.fold(actionsOnly ? String(trimmed.dropFirst()) : trimmed).trimmingCharacters(in: .whitespaces)
        let words = text.split(whereSeparator: \.isWhitespace).map(String.init)
        var ranked: [(Int, Row)] = []
        for entry in entries {
            if Task.isCancelled { return [] }
            let action: Bool
            if case .action = entry.row.target { action = true } else { action = false }
            if actionsOnly && !action { continue }
            if !choosingDraft, text.isEmpty, case .project = entry.row.target { continue }
            guard words.allSatisfy({ entry.terms.contains($0) }) else { continue }
            let rank: Int
            if text.isEmpty {
                rank = action && ranked.count < 4 ? 0 : (action ? 2 : 1)
            } else if entry.name == text { rank = 0 }
            else if entry.name.hasPrefix(text) { rank = 1 }
            else if entry.name.contains(text) { rank = 2 }
            else if words.allSatisfy({ entry.name.contains($0) }) { rank = 3 }
            else { rank = 4 }
            ranked.append((rank + (entry.secondary ? 5 : 0), entry.row))
        }
        var result: [Row] = []
        var threadCount = 0
        for (_, row) in ranked.sorted(by: { $0.0 < $1.0 }) {
            if case .thread = row.target {
                guard threadCount < 32 else { continue }
                threadCount += 1
            }
            result.append(row)
        }
        return result
    }

    func addingMessages(_ messages: [ThreadSummary], to local: [Row], query: String) -> [Row] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix(">") else { return local }
        let hidden = tags.hiddenIDs(in: parents + messages, isCached: false)
        var seen = Set(local.compactMap { row -> String? in
            guard case .thread(let id) = row.target else { return nil }
            return id
        })
        // Keep existing rows in place while the user is choosing a result.
        var result = local
        for thread in messages.prefix(32) where !hidden.contains(thread.id) && seen.insert(thread.id).inserted {
            if choosingDraft && (thread.archivedAt != nil || thread.isProviderAgent) { continue }
            let snippet = thread.searchSnippet?.trimmingCharacters(in: CharacterSet(charactersIn: "# "))
            result.append(Row(target: snippet == nil ? .thread(thread.id) : .message(thread, trimmed),
                              title: thread.title, detail: snippet ?? thread.preview ?? projectNames[thread.projectId],
                              symbol: "text.bubble"))
        }
        return result
    }
}

final class CommandPalette: UITableViewController, UISearchBarDelegate {
    private let data: WorkspaceData?
    private let choosingDraft: Bool
    private let index: Task<PaletteIndex, Never>
    private let run: (PaletteIndex.Target) -> Void
    private let search = UISearchBar()
    private var rows: [PaletteIndex.Row] = []
    private var lookup: Task<Void, Never>?
    private var selection = 0
    private var resultsReady = false
    private var submitWhenReady = false

    init(data: WorkspaceData?, shell: ShellSnapshot, current: String?, actions: [WorkspaceAction],
         machines: [SavedEnvironment], tags: SidebarTags, choosingDraft: Bool = false, run: @escaping (PaletteIndex.Target) -> Void) {
        self.choosingDraft = choosingDraft
        self.data = data
        self.run = run
        index = Task.detached(priority: .userInitiated) {
            PaletteIndex(actions: actions, shell: shell, current: current, machines: machines, tags: tags, choosingDraft: choosingDraft)
        }
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { lookup?.cancel(); index.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "result")
        search.placeholder = choosingDraft ? String(localized: "Choose a project or thread") : String(localized: "Commands, threads, projects")
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.enablesReturnKeyAutomatically = false
        search.delegate = self
        title = choosingDraft ? search.placeholder : String(localized: "Command palette")
        navigationItem.titleView = search
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        searchBar(search, textDidChange: "")
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        search.becomeFirstResponder()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange query: String) {
        lookup?.cancel()
        resultsReady = false
        submitWhenReady = false
        lookup = Task { [weak self, index, data] in
            let index = await index.value
            guard !Task.isCancelled else { return }
            let local = await Self.match(index, query)
            guard !Task.isCancelled else { return }
            self?.show(local, reset: true)
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let data, trimmed.count >= 2, !trimmed.hasPrefix(">") else { return }
            do {
                try await Task.sleep(for: .milliseconds(180))
                let matches = try await data.search(trimmed)
                let all = await Self.merge(index, query, matches, local)
                guard !Task.isCancelled else { return }
                self?.show(all, reset: false)
            } catch { /* Local matches stay available offline. */ }
        }
    }

    nonisolated private static func match(_ index: PaletteIndex, _ query: String) async -> [PaletteIndex.Row] {
        index.results(query)
    }

    nonisolated private static func merge(_ index: PaletteIndex, _ query: String, _ messages: [ThreadSummary],
                                          _ local: [PaletteIndex.Row]) async -> [PaletteIndex.Row] {
        index.addingMessages(messages, to: local, query: query)
    }

    private func show(_ result: [PaletteIndex.Row], reset: Bool) {
        resultsReady = true
        let oldCount = rows.count
        rows = result
        if reset {
            selection = 0
            tableView.reloadData()
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        } else if result.count > oldCount {
            tableView.insertRows(at: (oldCount..<result.count).map { IndexPath(row: $0, section: 0) }, with: .none)
        }
        contentUnavailableConfiguration = rows.isEmpty ? UIContentUnavailableConfiguration.search() : nil
        highlight()
        if submitWhenReady, !rows.isEmpty { choose(selection) }
    }

    private func highlight() {
        guard rows.indices.contains(selection) else { return }
        tableView.selectRow(at: IndexPath(row: selection, section: 0), animated: false, scrollPosition: .none)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "result", for: path)
        let row = rows[path.row]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.numberOfLines = 1
        content.secondaryText = row.detail
        if case .message(_, let query) = row.target, let detail = row.detail {
            let snippet = NSMutableAttributedString(string: detail)
            let range = (detail as NSString).range(of: query, options: [.caseInsensitive, .diacriticInsensitive])
            if range.location != NSNotFound { snippet.addAttribute(.foregroundColor, value: UIColor.label, range: range) }
            content.secondaryAttributedText = snippet
            content.secondaryTextProperties.numberOfLines = 2
        } else {
            content.secondaryTextProperties.numberOfLines = 1
        }
        content.secondaryTextProperties.color = .secondaryLabel
        content.image = UIImage(systemName: row.symbol)
        cell.contentConfiguration = content
        cell.backgroundColor = .black
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) { choose(path.row) }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
        if resultsReady && !rows.isEmpty { choose(selection) }
        else { submitWhenReady = true }
    }

    private func choose(_ row: Int) {
        guard resultsReady, rows.indices.contains(row), !isBeingDismissed else { return }
        lookup?.cancel()
        submitWhenReady = false
        resultsReady = false
        let target = rows[row].target
        dismiss(animated: true) { [run] in run(target) }
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(cancel)),
         UIKeyCommand(input: "k", modifierFlags: .command, action: #selector(cancel)),
         UIKeyCommand(input: UIKeyCommand.inputDownArrow, modifierFlags: [], action: #selector(moveSelection(_:))),
         UIKeyCommand(input: UIKeyCommand.inputUpArrow, modifierFlags: [], action: #selector(moveSelection(_:)))].map {
            $0.wantsPriorityOverSystemBehavior = true
            return $0
        }
    }

    @objc private func cancel() { dismiss(animated: true) }
    @objc private func moveSelection(_ command: UIKeyCommand) {
        guard !rows.isEmpty else { return }
        selection = (selection + (command.input == UIKeyCommand.inputDownArrow ? 1 : -1) + rows.count) % rows.count
        highlight()
        tableView.scrollToRow(at: IndexPath(row: selection, section: 0), at: .none, animated: false)
    }
}
