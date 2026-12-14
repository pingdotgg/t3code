import UIKit

// A settings row toggles everywhere. A machine row can open details, so only
// extend its switch vertically inside the accessory column.
final class RowSwitch: UISwitch {
    weak var row: UITableViewCell?

    private var hitArea: CGRect { bounds.insetBy(dx: 0, dy: min(0, (bounds.height - 44) / 2)) }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        hitArea.contains(point) || super.point(inside: point, with: event)
    }

    override var accessibilityFrame: CGRect {
        get {
            guard let row else { return UIAccessibility.convertToScreenCoordinates(hitArea, in: self) }
            return UIAccessibility.convertToScreenCoordinates(row.bounds, in: row)
        }
        set { super.accessibilityFrame = newValue }
    }
}

@MainActor
class SettingsList: UITableViewController {
    struct Section {
        let title: String?
        var rows: [Row]
        let footer: String?

        init(_ title: String? = nil, _ rows: [Row], footer: String? = nil) {
            self.title = title
            self.rows = rows
            self.footer = footer
        }

        func label(for row: Row) -> String {
            title.map { $0 + " · " + row.title } ?? row.title
        }
    }

    struct Row {
        enum Accessory {
            case none
            case disclosure
            case toggle(Bool, ((Bool) -> Void)?)
            case menu(String, UIMenu?)
            case meter(Double, quota: Bool = false)
        }

        let title: String
        let detail: String?
        var detailLines = 0
        let symbol: String?
        var thumbnail: UIImage?
        let color: UIColor
        let accessory: Accessory
        let action: (() -> Void)?

        init(_ title: String, detail: String? = nil, symbol: String? = nil, color: UIColor = .label,
             accessory: Accessory = .none, action: (() -> Void)? = nil) {
            self.title = title
            self.detail = detail
            self.symbol = symbol
            self.color = color
            self.accessory = accessory
            self.action = action
        }
    }

    var sections: [Section] = [] {
        didSet {
            guard isViewLoaded else { return }
            tableView.reloadData()
            if initialSearchMatch != nil, view.window != nil { revealMatch() }
        }
    }

    var initialSearchMatch: String?

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        revealMatch()
    }

    private func revealMatch() {
        guard let match = initialSearchMatch, !tableView.isDragging, !tableView.isDecelerating else { return }
        for (section, group) in sections.enumerated() where !group.rows.isEmpty {
            let row = group.rows.firstIndex { $0.title == match || $0.detail == match || group.label(for: $0) == match }
            guard row != nil || group.title == match else { continue }
            initialSearchMatch = nil
            let path = IndexPath(row: row ?? 0, section: section)
            tableView.scrollToRow(at: path, at: .middle, animated: false)
            // Self-sizing rows can move the target during the first layout.
            // Bring its section name into view before the user starts scrolling.
            if group.title != nil {
                DispatchQueue.main.async { [weak self] in
                    guard let self, let table = tableView, table.window != nil, !table.isTracking,
                          !table.isDecelerating, !table.isDragging, sections.indices.contains(section),
                          sections[section].title == group.title, sections[section].rows.indices.contains(path.row) else { return }
                    table.layoutIfNeeded()
                    let page = table.bounds.inset(by: table.adjustedContentInset)
                    let header = table.rectForHeader(inSection: section)
                    let target = table.rectForRow(at: path)
                    if target.maxY - header.minY <= page.height - 12 {
                        let limit = max(0, table.contentSize.height - page.height)
                        table.contentOffset.y = min(limit, header.minY) - table.adjustedContentInset.top
                    }
                }
            }
            return
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        tableView.rowHeight = UITableView.automaticDimension
        tableView.estimatedRowHeight = 52
        navigationItem.largeTitleDisplayMode = .never
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section].title
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        sections[section].footer
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let row = sections[indexPath.section].rows[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        cell.backgroundColor = .appPanel
        var content = cell.defaultContentConfiguration()
        content.text = row.title
        content.textProperties.color = row.color
        content.textProperties.numberOfLines = 0
        content.secondaryText = row.detail
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.numberOfLines = row.detailLines
        content.image = row.thumbnail ?? row.symbol.flatMap(UIImage.init(systemName:))
        if row.thumbnail != nil {
            content.imageProperties.maximumSize = CGSize(width: 44, height: 44)
            content.imageProperties.cornerRadius = 4
        }
        content.imageProperties.tintColor = row.color
        content.imageProperties.reservedLayoutSize = CGSize(width: row.thumbnail == nil ? 24 : 44, height: 0)
        cell.selectionStyle = row.action == nil ? .none : .default
        cell.accessoryView = nil
        cell.accessoryType = .none
        cell.accessibilityTraits = row.action == nil ? [] : .button
        switch row.accessory {
        case .none: break
        case .disclosure: cell.accessoryType = .disclosureIndicator
        case let .toggle(enabled, change):
            let control = RowSwitch()
            control.row = cell
            control.isOn = enabled
            control.isEnabled = change != nil
            control.accessibilityLabel = sections[indexPath.section].label(for: row)
            control.addAction(UIAction { action in
                guard let toggle = action.sender as? UISwitch else { return }
                change?(toggle.isOn)
            }, for: .valueChanged)
            cell.accessoryView = control
        case let .menu(value, menu):
            let button = TrailingMenuButton(type: .system)
            var configuration = UIButton.Configuration.plain()
            configuration.title = value
            configuration.image = menu == nil ? nil : UIImage(systemName: "chevron.up.chevron.down")
            configuration.preferredSymbolConfigurationForImage = .init(textStyle: .caption2)
            configuration.imagePlacement = .trailing
            configuration.imagePadding = 6
            configuration.titleLineBreakMode = .byTruncatingTail
            button.configuration = configuration
            button.menu = menu
            button.showsMenuAsPrimaryAction = true
            button.isEnabled = menu != nil
            button.accessibilityLabel = row.title
            button.accessibilityValue = value
            button.sizeToFit()
            button.frame.size.width = min(button.frame.width, tableView.bounds.width * 0.45)
            button.frame.size.height = max(44, button.frame.height)
            cell.accessoryView = button
            cell.selectionStyle = menu == nil ? .none : .default
        case let .meter(percent, quota):
            if !traitCollection.preferredContentSizeCategory.isAccessibilityCategory {
                let bar = UIProgressView(frame: CGRect(x: 0, y: 0, width: 82, height: 4))
                bar.progress = Float(min(1, max(0, percent / 100)))
                bar.progressTintColor = quota && percent < 20 ? .systemOrange : .systemBlue
                bar.isAccessibilityElement = false
                cell.accessoryView = bar
            }
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let row = sections[indexPath.section].rows[indexPath.row]
        if case .toggle = row.accessory {
            guard let control = tableView.cellForRow(at: indexPath)?.accessoryView as? UISwitch,
                  control.isEnabled else { return }
            control.setOn(!control.isOn, animated: true)
            control.sendActions(for: .valueChanged)
        } else if case let .menu(_, menu) = row.accessory, menu != nil {
            (tableView.cellForRow(at: indexPath)?.accessoryView as? UIButton)?.performPrimaryAction()
        } else {
            row.action?()
        }
    }

    func editMultiline(_ heading: String, value: String, apply: @escaping (String) -> Void) {
        let page = UIViewController()
        page.title = heading
        let editor = UITextView()
        editor.text = value
        editor.accessibilityLabel = heading
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.backgroundColor = .appBackground
        editor.textContainerInset = .init(top: 12, left: 16, bottom: 12, right: 16)
        editor.translatesAutoresizingMaskIntoConstraints = false
        page.view.addSubview(editor)
        NSLayoutConstraint.activate([
            editor.leadingAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.leadingAnchor),
            editor.trailingAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.trailingAnchor),
            editor.topAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.topAnchor),
            editor.bottomAnchor.constraint(equalTo: page.view.keyboardLayoutGuide.topAnchor)
        ])
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak page] _ in
            page?.dismiss(animated: true)
        })
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak page] _ in
            let text = editor.text ?? ""
            page?.dismiss(animated: true) { apply(text) }
        })
        presentWorkspaceSheet(page) { editor.becomeFirstResponder() }
    }

    func failure(_ message: String) {
        let alert = paneAlert(title: String(localized: "Couldn’t complete this request"), message: message)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        present(alert, animated: true)
    }

    static func date(_ field: JSON) -> String? {
        guard let value = field.string else { return nil }
        let parsed = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value)
        guard let date = parsed ?? (try? Date.ISO8601FormatStyle().parse(value)) else { return nil }
        return date.formatted(date: .abbreviated, time: .shortened)
    }
}

final class SettingsPane: SettingsList, UISearchResultsUpdating {
    var build: (String) -> [Section] = { _ in [] }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        rebuild()
    }

    func rebuild() {
        sections = build(navigationItem.searchController?.searchBar.text ?? "")
    }

    func updateSearchResults(for searchController: UISearchController) { rebuild() }
}
