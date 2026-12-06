import UIKit

extension ChatProvider {
    // Use the same marks as the mobile app's context chips. Unknown drivers keep their name.
    var mark: UIImage? {
        let key = driver ?? id
        guard ["codex", "claudeAgent", "antigravity", "cursor", "fx", "kiro", "muse", "opencode", "pi"].contains(key),
              let image = UIImage(named: "provider-\(key)")?.cgImage else { return nil }
        return UIImage(cgImage: image, scale: CGFloat(image.width) / 18, orientation: .up).withRenderingMode(.alwaysOriginal)
    }
}

struct ComposerModelKey: Hashable, Codable {
    let provider: String
    let model: String

    init(_ provider: String, _ model: String) {
        self.provider = provider
        self.model = model
    }

    init?(_ raw: JSON) {
        guard let provider = raw["provider"].string, let model = raw["model"].string else { return nil }
        self.init(provider, model)
    }

    func favoritePatch(_ enabled: Bool) -> JSON {
        ["patch": ["setModelFavorites": [[
            "provider": .string(provider), "model": .string(model), "favorite": .bool(enabled),
        ]]]]
    }

    private static func storageKey(_ environment: String) -> String { "composer.recentModels." + environment }

    static func recent(in environment: String) -> [Self] {
        guard let data = UserDefaults.standard.data(forKey: storageKey(environment)) else { return [] }
        return (try? JSONDecoder().decode([Self].self, from: data)) ?? []
    }

    static func forget(in environment: String) {
        UserDefaults.standard.removeObject(forKey: storageKey(environment))
    }

    func remember(in environment: String) {
        var list = Self.recent(in: environment)
        guard list.first != self else { return }
        list.removeAll { $0 == self }
        list.insert(self, at: 0)
        UserDefaults.standard.set(try? JSONEncoder().encode(Array(list.prefix(5))), forKey: Self.storageKey(environment))
    }
}

final class ModelPickerController: UITableViewController, UISearchResultsUpdating {
    private struct Row {
        let provider: ChatProvider
        let model: ChatModel
        var key: ComposerModelKey { ComposerModelKey(provider.id, model.id) }
    }

    var onSelect: ((ChatProvider, ChatModel) throws -> Void)?
    private var providers: [ChatProvider]?
    private var selection: ChatSelection?
    private let recent: [ComposerModelKey]
    private let rpc: RPCClient?
    private var favorites: [ComposerModelKey]
    private var updating = false
    private var sections: [(title: String, showProvider: Bool, rows: [Row])] = []
    private let search = UISearchController(searchResultsController: nil)

    init(catalog: ProviderCatalog?, selection: ChatSelection?, environment: String, rpc: RPCClient) {
        providers = catalog?.providers
        favorites = catalog?.favorites.compactMap(ComposerModelKey.init) ?? []
        recent = ComposerModelKey.recent(in: environment)
        self.selection = selection
        self.rpc = rpc
        super.init(style: .plain)
    }

    init(providers: [ChatProvider], selection: ChatSelection?) {
        self.providers = providers
        self.selection = selection
        favorites = []
        recent = []
        rpc = nil
        super.init(style: .plain)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Model")
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.navigationController?.presentingViewController?.dismiss(animated: true)
        })
        search.obscuresBackgroundDuringPresentation = false
        search.searchBar.placeholder = String(localized: "Search models and providers")
        search.searchResultsUpdater = self
        navigationItem.searchController = search
        navigationItem.preferredSearchBarPlacement = .stacked
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
        tableView.backgroundColor = .systemBackground
        tableView.separatorStyle = .none
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "model")
        updateSearchResults(for: search)
    }

    func update(catalog: ProviderCatalog?, selection: ChatSelection?) {
        let favorites = updating ? self.favorites : catalog?.favorites.compactMap(ComposerModelKey.init) ?? []
        guard providers != catalog?.providers || self.selection != selection || self.favorites != favorites else { return }
        providers = catalog?.providers
        self.selection = selection
        self.favorites = favorites
        if isViewLoaded { updateSearchResults(for: search) }
    }

    func updateSearchResults(for searchController: UISearchController) {
        let terms = (searchController.searchBar.text ?? "").split(whereSeparator: \.isWhitespace)
        let promoted = terms.isEmpty ? Set(favorites + recent) : []
        var available: [ComposerModelKey: Row] = [:]
        sections = (providers ?? []).compactMap { provider in
            let rows = provider.models.compactMap { model -> Row? in
                guard terms.allSatisfy({ "\(provider.name) \(model.name) \(model.id)".localizedStandardContains(String($0)) }) else { return nil }
                let row = Row(provider: provider, model: model)
                guard promoted.contains(row.key) else { return row }
                available[row.key] = row
                return nil
            }
            return rows.isEmpty ? nil : (provider.name, false, rows)
        }
        if terms.isEmpty {
            let starred = favorites.compactMap { available.removeValue(forKey: $0) }
            let last = recent.compactMap { available.removeValue(forKey: $0) }
            if !last.isEmpty { sections.insert((String(localized: "Recent"), true, last), at: 0) }
            if !starred.isEmpty { sections.insert((String(localized: "Favorites"), true, starred), at: 0) }
        }
        if sections.isEmpty {
            var empty = UIContentUnavailableConfiguration.empty()
            empty.text = providers == nil ? String(localized: "Reconnecting…")
                : terms.isEmpty ? String(localized: "No providers available.") : String(localized: "No results")
            contentUnavailableConfiguration = empty
        } else {
            contentUnavailableConfiguration = nil
        }
        tableView.reloadData()
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, "\r"].map { key in
            let command = UIKeyCommand(input: key, modifierFlags: [], action: #selector(navigate(_:)))
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    @objc private func navigate(_ command: UIKeyCommand) {
        guard !sections.isEmpty, search.searchBar.searchTextField.markedTextRange == nil else { return }
        let selected = tableView.indexPathForSelectedRow
        let first = IndexPath(row: 0, section: 0)
        if command.input == "\r" {
            tableView(tableView, didSelectRowAt: selected ?? first)
            return
        }
        let step = command.input == UIKeyCommand.inputDownArrow ? 1 : -1
        var index = selected ?? first
        if selected != nil || step < 0 { index.row += step }
        if index.row < 0 {
            index.section = (index.section + sections.count - 1) % sections.count
            index.row = sections[index.section].rows.count - 1
        } else if index.row >= sections[index.section].rows.count {
            index.section = (index.section + 1) % sections.count
            index.row = 0
        }
        tableView.selectRow(at: index, animated: false, scrollPosition: .middle)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section].title
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "model", for: indexPath)
        let group = sections[indexPath.section]
        let row = group.rows[indexPath.row]
        let selected = row.provider.id == selection?.instanceId && row.model.id == selection?.model
        cell.backgroundColor = .clear
        if selected { cell.accessibilityTraits.insert(.selected) }
        else { cell.accessibilityTraits.remove(.selected) }
        var content = cell.defaultContentConfiguration()
        content.text = row.model.name
        content.secondaryText = group.showProvider ? row.provider.name : nil
        content.image = selected ? UIImage(systemName: "checkmark") : row.provider.mark
        content.imageProperties.tintColor = .label
        content.imageProperties.reservedLayoutSize = CGSize(width: 20, height: 20)
        content.directionalLayoutMargins.top = 12
        content.directionalLayoutMargins.bottom = 12
        cell.contentConfiguration = content

        guard rpc != nil else { return cell }
        let key = row.key
        let starred = favorites.contains(key)
        let star = UIButton(type: .system)
        star.frame = CGRect(x: 0, y: 0, width: 44, height: 44)
        star.setImage(UIImage(systemName: starred ? "star.fill" : "star"), for: .normal)
        star.tintColor = starred ? .systemYellow : .secondaryLabel
        star.accessibilityLabel = starred ? String(localized: "Remove \(row.model.name) from favorites") :
            String(localized: "Add \(row.model.name) to favorites")
        star.isEnabled = !updating
        star.addAction(UIAction { [weak self] _ in self?.toggle(key) }, for: .touchUpInside)
        cell.accessoryView = star
        return cell
    }

    private func toggle(_ key: ComposerModelKey) {
        guard !updating, let rpc else { return }
        updating = true
        let prior = favorites
        let adding = !prior.contains(key)
        if adding { favorites.append(key) } else { favorites.removeAll { $0 == key } }
        UISelectionFeedbackGenerator(view: tableView).selectionChanged()
        updateSearchResults(for: search)
        Task {
            defer { updating = false; updateSearchResults(for: search) }
            do {
                let settings = try await rpc.call("server.updateSettings", key.favoritePatch(adding))
                favorites = (settings["favorites"].array ?? []).compactMap(ComposerModelKey.init)
            } catch {
                favorites = prior
                let alert = UIAlertController(title: String(localized: "Couldn’t update favorites"),
                                              message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                (presentedViewController ?? self).present(alert, animated: true)
            }
        }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard let onSelect, sections.indices.contains(indexPath.section),
              sections[indexPath.section].rows.indices.contains(indexPath.row) else { return }
        let row = sections[indexPath.section].rows[indexPath.row]
        do {
            try onSelect(row.provider, row.model)
            navigationController?.presentingViewController?.dismiss(animated: true)
        } catch {
            tableView.deselectRow(at: indexPath, animated: true)
            let alert = UIAlertController(title: String(localized: "Select model"),
                                          message: error.localizedDescription, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            (presentedViewController ?? self).present(alert, animated: true)
        }
    }
}
