import UIKit

final class ThreadSearchHeader: UIView, UITextFieldDelegate {
    let field = NavigationSearchField()
    var onChange: ((_ query: String, _ typing: Bool) -> Void)?
    var canFocus: () -> Bool = { true }
    private let history = UIButton(type: .system)
    private let cache: WorkspaceCache
    private var lookup: Task<Void, Never>?
    private var trailing: NSLayoutConstraint!
    private var fieldHeight: NSLayoutConstraint!

    init(id: String, placeholder: String, cache: WorkspaceCache = .shared) {
        self.cache = cache
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 60))
        field.accessibilityIdentifier = id
        field.placeholder = placeholder
        field.accessibilityLabel = String(localized: "Search threads and messages")
        field.clearButtonMode = .always
        field.smartQuotesType = .no
        field.delegate = self
        field.addTarget(self, action: #selector(edited), for: .editingChanged)
        history.accessibilityIdentifier = id + ".history"
        history.accessibilityLabel = String(localized: "Recent searches")
        history.setImage(UIImage(systemName: "clock"), for: .normal)
        history.setPreferredSymbolConfiguration(.init(pointSize: 21), forImageIn: .normal)
        history.tintColor = .secondaryLabel
        history.showsMenuAsPrimaryAction = true
        history.isHidden = true
        history.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self, cache] complete in
            Task { @MainActor in
                let queries = await cache.recentSearches()
                complete(self?.actions(queries) ?? [])
            }
        }])
        for view in [field, history] {
            addSubview(view)
            view.translatesAutoresizingMaskIntoConstraints = false
            view.centerYAnchor.constraint(equalTo: centerYAnchor).isActive = true
        }
        fieldHeight = field.heightAnchor.constraint(equalToConstant: 44)
        trailing = field.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -16)
        NSLayoutConstraint.activate([
            field.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 16), trailing, fieldHeight,
            history.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -8),
            history.heightAnchor.constraint(equalToConstant: 44),
            history.widthAnchor.constraint(equalToConstant: 44)
        ])
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (header: ThreadSearchHeader, _) in
            header.sizeField()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { sizeField() }
        updateHistory()
    }

    private func sizeField() {
        let height = max(44, ceil(UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection).lineHeight) + 16)
        guard fieldHeight.constant != height else { return }
        fieldHeight.constant = height
        frame.size.height = height + 16
        if let table = superview as? UITableView, table.tableHeaderView === self { table.tableHeaderView = self }
    }

    private func updateHistory() {
        lookup?.cancel()
        guard window != nil else { return }
        lookup = Task { [weak self, cache] in
            let empty = await cache.recentSearches().isEmpty
            guard !Task.isCancelled, let self, history.isHidden != empty else { return }
            history.isHidden = empty
            trailing.constant = empty ? -16 : -56
        }
    }

    @objc private func edited() {
        guard field.markedTextRange == nil else { return }
        onChange?(ThreadSearchQuery.trim(field.text ?? ""), true)
    }

    func textFieldShouldBeginEditing(_ textField: UITextField) -> Bool {
        canFocus()
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        remember()
        textField.resignFirstResponder()
        return true
    }

    func remember() {
        guard let text = field.text, !text.isEmpty else { return }
        let time = ContinuousClock.now
        Task { [weak self, cache] in
            await cache.rememberSearch(ThreadSearchQuery.trim(text), at: time)
            self?.updateHistory()
        }
    }

    private func actions(_ queries: [String]) -> [UIMenuElement] {
        guard !queries.isEmpty else { updateHistory(); return [] }
        let recent = queries.map { query in
            UIAction(title: query) { [weak self] _ in
                guard let self else { return }
                field.text = query
                field.resignFirstResponder()
                onChange?(query, false)
            }
        }
        let clear = UIAction(title: String(localized: "Clear search history"), image: UIImage(systemName: "trash"),
                             attributes: .destructive) { [weak self, cache] _ in
            self?.field.text = nil
            self?.onChange?("", false)
            Task {
                try? await cache.clearRecentSearches()
                self?.updateHistory()
            }
        }
        return [UIMenu(title: String(localized: "Recent searches"), options: .displayInline, children: recent), clear]
    }
}
