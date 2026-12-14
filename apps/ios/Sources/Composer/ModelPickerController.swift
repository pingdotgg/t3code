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

    func favoriteRow(in providers: [ChatProvider]?) -> Self {
        guard let slug = providers?.first(where: { $0.id == provider })?.favoriteAliases[model] else { return self }
        return Self(provider, slug)
    }

    func favoritePatch(_ enabled: Bool, saved: [Self] = []) -> JSON {
        var seen = Set<String>()
        let names = [model] + (enabled ? [] : saved.filter { $0.provider == provider }.map(\.model))
        let changes: [JSON] = names.filter { seen.insert($0).inserted }.map {
            ["provider": .string(provider), "model": .string($0), "favorite": .bool(enabled)]
        }
        return ["patch": ["setModelFavorites": .array(changes)]]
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

struct TurnModel: Equatable {
    let key: ComposerModelKey
    let reported: Bool
}

extension ThreadDetail {
    var runningModel: TurnModel? {
        guard let id = thread.activeRunId, let run = rewindRuns[id],
              let model = reportedModel ?? run["modelSelection"]["model"].string,
              let provider = run["modelSelection"]["instanceId"].string ?? run["providerInstanceId"].string else { return nil }
        return TurnModel(key: ComposerModelKey(provider, model), reported: reportedModel != nil)
    }
}

final class ModelPickerController: UITableViewController {
    struct Display: Equatable {
        var key: ComposerModelKey?
        var name: String?
        var checking = false
    }

    private struct Row {
        let provider: ChatProvider
        let model: ChatModel
        var key: ComposerModelKey { ComposerModelKey(provider.id, model.id) }
    }

    var onSelect: ((ChatProvider, ChatModel) throws -> Void)?
    var onRetry: (() -> Void)?
    var lockedProviderID: String? {
        didSet { if isViewLoaded, oldValue != lockedProviderID { filter() } }
    }
    private var problem: String?
    private var providers: [ChatProvider]?
    private var selection: Display
    private let recent: [ComposerModelKey]
    private let rpc: RPCClient?
    private var favorites: [ComposerModelKey]
    private var savedByRow: [ComposerModelKey: [ComposerModelKey]] = [:]
    private var updating = false
    private var sections: [(title: String, showProvider: Bool, rows: [Row])] = []
    private let search = NavigationSearchField()
    private let settings = UIButton(type: .system)
    private let destination = UILabel()

    init(catalog: ProviderCatalog?, selection: Display, problem: String?, environment: String, rpc: RPCClient) {
        providers = catalog?.providers
        self.problem = problem
        favorites = catalog?.favorites.compactMap(ComposerModelKey.init) ?? []
        recent = ComposerModelKey.recent(in: environment)
        self.selection = selection
        self.rpc = rpc
        super.init(style: .plain)
    }

    init(providers: [ChatProvider], selection: ChatSelection?) {
        self.providers = providers
        self.selection = Display(key: selection.map { ComposerModelKey($0.instanceId, $0.model) })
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
        search.attributedPlaceholder = NSAttributedString(
            string: String(localized: "Search models"), attributes: [.foregroundColor: UIColor.label.withAlphaComponent(0.72)])
        search.addTarget(self, action: #selector(filter), for: .editingChanged)
        search.addTarget(search, action: #selector(UIResponder.resignFirstResponder), for: .editingDidEndOnExit)
        navigationItem.titleView = search.header { [weak self] in
            self?.navigationController?.presentingViewController?.dismiss(animated: true)
        }
        search.accessibilityLabel = String(localized: "Search models and providers")
        destination.numberOfLines = 3
        destination.maximumContentSizeCategory = .accessibilityExtraLarge
        destination.font = .preferredFont(forTextStyle: .footnote)
        destination.adjustsFontForContentSizeCategory = true
        destination.textAlignment = .center
        destination.accessibilityIdentifier = "model.destination"
        tableView.backgroundColor = .systemBackground
        tableView.separatorStyle = .none
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "model")
        filter()
    }

    func setOptions(_ title: String?, destination: String?, menu: UIMenu?) {
        self.destination.text = destination
        guard let title, let menu else {
            settings.menu = nil
            if isViewLoaded { updateHeader() }
            return
        }
        settings.maximumContentSizeCategory = .accessibilityExtraLarge
        settings.menu = menu
        if settings.configuration?.title == title, settings.configuration?.subtitle == destination {
            updateHeader()
            return
        }
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "slider.horizontal.3")
        config.imagePadding = 12
        config.title = title
        config.titleAlignment = .leading
        config.subtitle = destination
        config.subtitleLineBreakMode = .byWordWrapping
        config.baseForegroundColor = .label
        config.contentInsets = .init(top: 8, leading: 18, bottom: 8, trailing: 18)
        settings.configuration = config
        settings.accessibilityIdentifier = "model.settings"
        settings.accessibilityLabel = String(localized: "Settings")
        settings.accessibilityValue = [title, destination].compactMap { $0 }.joined(separator: ", ")
        settings.contentHorizontalAlignment = .leading
        settings.showsMenuAsPrimaryAction = true
        updateHeader()
        tableView.setNeedsLayout()
    }

    private func updateHeader() {
        let show = settings.menu != nil && (search.text ?? "").isEmpty
        let header: UIView? = show ? settings : (destination.text == nil ? nil : destination)
        guard header !== tableView.tableHeaderView else { return }
        header?.frame = CGRect(x: 0, y: 0, width: tableView.bounds.width, height: 52)
        tableView.tableHeaderView = header
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let header = tableView.tableHeaderView, tableView.bounds.width > 0 else { return }
        // UIKit can replace the label when search brings the header back.
        if header === settings, let label = settings.subtitleLabel, label.numberOfLines != 4 { label.numberOfLines = 4 }
        let size = header.sizeThatFits(CGSize(width: tableView.bounds.width, height: .greatestFiniteMagnitude))
        let height = header === settings ? max(44, ceil(size.height)) : ceil(size.height) + 12
        if header.frame.height != height {
            header.frame.size.height = height
            tableView.tableHeaderView = header
        }
    }

    func update(catalog: ProviderCatalog?, selection: Display, problem: String?) {
        let favorites = updating ? self.favorites : catalog?.favorites.compactMap(ComposerModelKey.init) ?? []
        guard providers != catalog?.providers || self.selection != selection || self.favorites != favorites ||
                self.problem != problem else { return }
        self.problem = problem
        providers = catalog?.providers
        self.selection = selection
        self.favorites = favorites
        if isViewLoaded { filter() }
    }

    @objc private func filter() {
        let terms = (search.text ?? "").split(whereSeparator: \.isWhitespace)
        let previous = tableView.tableHeaderView
        updateHeader()
        if tableView.tableHeaderView !== previous { tableView.contentOffset.y = -tableView.adjustedContentInset.top }
        savedByRow.removeAll(keepingCapacity: true)
        let favorites = self.favorites.map { saved in
            let key = saved.favoriteRow(in: providers)
            savedByRow[key, default: []].append(saved)
            return key
        }
        let promoted = terms.isEmpty ? Set(favorites + recent) : []
        var available: [ComposerModelKey: Row] = [:]
        sections = (providers ?? []).compactMap { provider in
            if let lockedProviderID, provider.id != lockedProviderID { return nil }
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
        guard !sections.isEmpty, search.markedTextRange == nil else { return }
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

    private var canRetry: Bool { providers == nil && problem != nil && onRetry != nil }

    override func numberOfSections(in tableView: UITableView) -> Int { max(1, sections.count) }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections.isEmpty ? 1 : sections[section].rows.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections.isEmpty ? nil : sections[section].title
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if sections.isEmpty {
            let cell = UITableViewCell()
            var content = UIListContentConfiguration.subtitleCell()
            if providers == nil {
                content.text = problem ?? String(localized: "Loading…")
            } else if selection.checking {
                content.text = String(localized: "Checking model…")
            } else {
                let empty = (search.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                content.text = empty ? String(localized: "No providers available.") : String(localized: "No results")
            }
            cell.backgroundColor = .clear
            if canRetry {
                content.secondaryText = String(localized: "Retry connection")
                content.secondaryTextProperties.color = .systemBlue
                content.textToSecondaryTextVerticalPadding = 8
                cell.isAccessibilityElement = true
                cell.accessibilityLabel = [content.text, content.secondaryText].compactMap { $0 }.joined(separator: ", ")
                cell.accessibilityTraits.insert(.button)
            } else {
                cell.selectionStyle = .none
            }
            cell.contentConfiguration = content
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "model", for: indexPath)
        let group = sections[indexPath.section]
        let row = group.rows[indexPath.row]
        let selected = row.key == selection.key
        cell.backgroundColor = .clear
        if selected { cell.accessibilityTraits.insert(.selected) }
        else { cell.accessibilityTraits.remove(.selected) }
        var content = cell.defaultContentConfiguration()
        content.text = row.model.name
        content.secondaryText = group.showProvider && row.provider.name != row.model.name ? row.provider.name : nil
        if selected && selection.checking {
            content.secondaryText = [content.secondaryText, String(localized: "Checking model…")]
                .compactMap { $0 }.joined(separator: " · ")
        }
        content.image = selected ? UIImage(systemName: "checkmark") : row.provider.mark
        content.imageProperties.tintColor = .label
        content.imageProperties.reservedLayoutSize = CGSize(width: 20, height: 20)
        content.directionalLayoutMargins.top = 12
        content.directionalLayoutMargins.bottom = 12
        cell.contentConfiguration = content

        guard rpc != nil else { return cell }
        let key = row.key
        let starred = savedByRow[key] != nil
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
        let saved = savedByRow[key] ?? []
        let adding = saved.isEmpty
        if adding { favorites.append(key) } else { favorites.removeAll { saved.contains($0) } }
        UISelectionFeedbackGenerator(view: tableView).selectionChanged()
        filter()
        Task {
            defer { updating = false; filter() }
            do {
                let settings = try await rpc.call("server.updateSettings", key.favoritePatch(adding, saved: saved))
                favorites = (settings["favorites"].array ?? []).compactMap(ComposerModelKey.init)
            } catch {
                favorites = prior
                let alert = paneAlert(title: String(localized: "Couldn’t update favorites"),
                                              message: error.localizedDescription)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                (presentedViewController ?? self).present(alert, animated: true)
            }
        }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        if sections.isEmpty {
            tableView.deselectRow(at: indexPath, animated: false)
            if canRetry { onRetry?() }
            return
        }
        guard let onSelect, sections.indices.contains(indexPath.section),
              sections[indexPath.section].rows.indices.contains(indexPath.row) else { return }
        let row = sections[indexPath.section].rows[indexPath.row]
        do {
            try onSelect(row.provider, row.model)
            navigationController?.presentingViewController?.dismiss(animated: true)
        } catch {
            tableView.deselectRow(at: indexPath, animated: true)
            let alert = paneAlert(title: String(localized: "Select model"),
                                          message: error.localizedDescription)
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            (presentedViewController ?? self).present(alert, animated: true)
        }
    }
}
