import UIKit

final class ThreadSettingsViewController: SettingsList {
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let supportsAutoSettle: Bool
    private let supportsToolPreconditions: Bool
    private var preferences: ThreadPreferences
    private var knownTags: [String]
    private var pending: ThreadPreferences.Pending?
    private weak var tools: SettingsPane?
    private var toolList: JSON?
    private var toolError: String?
    private var loading: Task<Void, Never>?
    private lazy var resetTools = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Reset all to defaults"), image: UIImage(systemName: "arrow.counterclockwise")
    ) { [weak self] _ in self?.confirmReset() })

    private var writable: Bool { environment.permissions.contains("orchestration:operate") && !preferences.moved }
    private var editable: Bool { writable && pending == nil }

    init(rpc: RPCClient, environment: SavedEnvironment, thread: ThreadSummary, catalog: ProviderCatalog?) {
        self.rpc = rpc
        self.environment = environment
        supportsAutoSettle = catalog?.supportsThreadAutoSettle == true
        supportsToolPreconditions = catalog?.supportsToolPreconditions == true
        preferences = ThreadPreferences(thread)
        knownTags = preferences.tags
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { loading?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Thread settings")
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        rebuild()
    }

    func update(_ thread: ThreadSummary, sequence: Int) {
        guard thread.id == preferences.id else { return }
        let next = ThreadPreferences(thread)
        pending?.observedSequence = sequence
        let finished = pending?.finished(in: next) == true
        guard next != preferences || finished else { return }
        if finished { pending = nil }
        preferences = next
        for tag in next.tags { remember(tag) }
        rebuild()
    }

    private func remember(_ tag: String) {
        if !knownTags.contains(where: { $0.utf8.elementsEqual(tag.utf8) }) { knownTags.append(tag) }
    }

    private func rebuild() {
        var list: [Section] = []
        if supportsAutoSettle {
            let value = pending?.command["enabled"].bool ?? preferences.autoSettle
            let change: (Bool) -> Void = { [weak self] in self?.send(.autoSettle($0)) }
            let row = Row(String(localized: "Allow auto-settle"), symbol: "checkmark.circle",
                          accessory: .toggle(value, editable && !preferences.archived ? change : nil))
            list.append(Section(nil, [row], footer: String(localized: "When on, this thread follows your auto-settle settings.")))
        }
        if environment.permissions.contains("orchestration:read") {
            list.append(Section(nil, [Row(String(localized: "Skills & MCP"), symbol: "wrench.and.screwdriver", accessory: .disclosure) { [weak self] in
                self?.showTools()
            }]))
        }
        var tags = knownTags.map { tag in
            let changing = pending?.command["tag"].string?.utf8.elementsEqual(tag.utf8) == true
            let value = changing ? pending?.command["tagged"].bool == true : preferences.contains(tag)
            let change: (Bool) -> Void = { [weak self] in self?.send(.tag(tag, $0)) }
            return Row(tag, symbol: "tag", accessory: .toggle(value, editable ? change : nil))
        }
        if editable {
            tags.append(Row(String(localized: "Add tag"), symbol: "plus", color: .systemBlue) { [weak self] in self?.addTag() })
        }
        if !tags.isEmpty { list.append(Section(String(localized: "Tags"), tags)) }
        if list.isEmpty { list.append(Section(nil, [Row(String(localized: "No thread settings available."))])) }
        sections = list
        rebuildTools()
    }

    private func addTag() {
        let alert = UIAlertController(title: String(localized: "Add tag"),
                                      message: String(localized: "Use up to 64 characters. Tags are case-sensitive."),
                                      preferredStyle: .alert)
        let add = UIAlertAction(title: String(localized: "Add"), style: .default) { [weak self, weak alert] _ in
            guard let name = ThreadPreferences.tag(alert?.textFields?.first?.text ?? "") else { return }
            self?.send(.tag(name, true))
        }
        add.isEnabled = false
        alert.addTextField { [weak self, weak add] field in
            field.placeholder = String(localized: "Tag name")
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.addAction(UIAction { [weak self, weak field, weak add] _ in
                let name = ThreadPreferences.tag(field?.text ?? "")
                add?.isEnabled = name.map { self?.preferences.contains($0) == false } ?? false
            }, for: .editingChanged)
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(add)
        alert.preferredAction = add
        present(alert, animated: true)
    }

    private func send(_ change: ThreadPreferences.Change) {
        guard editable, let command = preferences.command(change) else { rebuild(); return }
        // Each tool write replaces the full map. Wait for the live thread before building another.
        pending = ThreadPreferences.Pending(change: change, command: command)
        if let tag = command["tag"].string { remember(tag) }
        rebuild()
        Task { [weak self, rpc] in
            do {
                let result = try await rpc.call("orchestration.dispatchCommand", command)
                guard let self, pending?.command == command else { return }
                try pending?.acknowledge(result)
                if pending?.finished(in: preferences) == true {
                    pending = nil
                    rebuild()
                }
            } catch {
                guard let self, pending?.command == command else { return }
                pending = nil
                rebuild()
                (tools ?? self).failure(error.localizedDescription)
            }
        }
    }

    private func showTools() {
        let pane = SettingsPane(style: .insetGrouped)
        pane.title = String(localized: "Skills & MCP")
        let search = UISearchController(searchResultsController: nil)
        search.obscuresBackgroundDuringPresentation = false
        search.searchResultsUpdater = pane
        pane.navigationItem.searchController = search
        pane.definesPresentationContext = true
        tools = pane
        navigationController?.pushViewController(pane, animated: true)
        loadTools()
    }

    private func loadTools() {
        loading?.cancel()
        toolError = nil
        toolList = nil
        rebuildTools()
        loading = Task { [weak self, rpc, id = preferences.id] in
            do {
                let result = try await rpc.call("tools.list", ["threadId": .string(id)])
                guard !Task.isCancelled else { return }
                self?.toolList = result
            } catch {
                guard !Task.isCancelled else { return }
                self?.toolError = error.localizedDescription
            }
            self?.rebuildTools()
        }
    }

    private func rebuildTools() {
        guard let tools else { return }
        let canReset = toolList != nil && supportsToolPreconditions && writable && !preferences.running && !preferences.reflects(.resetTools)
        resetTools.isEnabled = pending == nil
        tools.navigationItem.rightBarButtonItem = canReset ? resetTools : nil
        // Keep menu construction and wire decoding out of the search field’s keystroke path.
        let rows = toolSections()
        tools.build = { query in
            guard !query.isEmpty, rows.count > 1 else { return rows }
            let matches = rows.dropFirst().compactMap { section -> Section? in
                let filtered = section.rows.compactMap { row -> Row? in
                    guard row.title.localizedCaseInsensitiveContains(query)
                        || row.detail?.localizedCaseInsensitiveContains(query) == true else { return nil }
                    var match = row
                    match.detailLines = 0
                    return match
                }
                return filtered.isEmpty ? nil : Section(section.title, filtered)
            }
            if matches.isEmpty { return [Section(nil, [Row(String(localized: "No matching tools."), color: .secondaryLabel)])] }
            return matches
        }
        tools.rebuild()
    }

    private func toolSections() -> [Section] {
        if let toolError {
            return [Section(nil, [Row(String(localized: "Try again"), detail: toolError, symbol: "arrow.clockwise") { [weak self] in
                self?.loadTools()
            }])]
        }
        guard let toolList else { return [Section(nil, [Row(String(localized: "Loading tools…"))])] }
        let overrides = pending?.command.object?["toolOverrides"] ?? preferences.overrides
        let canChange = supportsToolPreconditions && editable && !preferences.running
        var list: [Section] = []
        for kind in ThreadTool.Kind.allCases {
            let matches = ThreadTool.list(toolList, overrides: overrides, kind: kind)
            let rows = matches.map { toolRow($0, overrides: overrides, canChange: canChange) }
            let title = kind == .skills ? String(localized: "Skills") : String(localized: "MCP servers")
            if !rows.isEmpty { list.append(Section(title, rows)) }
        }
        if list.isEmpty {
            return [Section(nil, [Row(String(localized: "No tools available."), color: .secondaryLabel)])]
        }
        let note: String
        if !writable { note = String(localized: "This thread is read only.") }
        else if !supportsToolPreconditions { note = String(localized: "Update the host to change tools.") }
        else if preferences.running { note = String(localized: "Wait for this turn to finish before changing tools.") }
        else { note = String(localized: "Changes apply to the next turn in this thread.") }
        list.insert(Section(nil, [], footer: note), at: 0)
        return list
    }

    private func confirmReset() {
        guard let tools else { return }
        let alert = tools.paneAlert(title: String(localized: "Reset all tools?"),
                                    message: String(localized: "This thread will use the default MCP servers and skills."))
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Reset"), style: .destructive) { [weak self, shown = preferences.overrides] _ in
            guard let self else { return }
            guard shown == preferences.overrides else {
                self.tools?.failure(String(localized: "The tool settings changed. Review them and try again."))
                return
            }
            send(.resetTools)
        })
        tools.present(alert, animated: true)
    }

    private func toolRow(_ tool: ThreadTool, overrides: JSON, canChange: Bool) -> Row {
        let choice = tool.choice(in: overrides)
        let on = String(localized: "On")
        let off = String(localized: "Off")
        let inherited = tool.inherited.map { $0 ? String(localized: "Default (on)") : String(localized: "Default (off)") }
        let value = choice.map { $0 ? on : off } ?? inherited ?? String(localized: "Default")
        var items: [UIMenuElement] = []
        if let description = tool.detail, !description.isEmpty {
            items.append(UIAction(title: String(localized: "Details"), image: UIImage(systemName: "info.circle")) { [weak self] _ in
                guard let tools = self?.tools else { return }
                let alert = tools.paneAlert(title: tool.name, message: description)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                tools.present(alert, animated: true)
            })
        }
        if canChange {
            func option(_ title: String, _ setting: Bool?) -> UIAction {
                UIAction(title: title, state: choice == setting ? .on : .off) { [weak self] _ in
                    guard let self else { return }
                    guard tool.choice(in: preferences.overrides) == choice else {
                        tools?.failure(String(localized: "The tool settings changed. Review them and try again."))
                        return
                    }
                    send(.tool(tool, setting))
                }
            }
            var actions = [option(inherited ?? String(localized: "Reset"), nil)]
            if inherited != nil { actions += [option(on, true), option(off, false)] }
            items.append(UIMenu(options: [.displayInline, .singleSelection], children: actions))
        }
        let detail = tool.inherited == nil ? String(localized: "No longer available") : tool.detail
        let menu = items.isEmpty ? nil : UIMenu(children: items)
        var row = Row(tool.name, detail: detail, accessory: .menu(value, menu))
        row.detailLines = 3
        return row
    }
}
