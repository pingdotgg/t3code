import UIKit

final class WebhookSettingsViewController: SettingsList {
    private let rpc: RPCClient
    private let taskID: String?
    private var schedule: JSON
    private let onChange: (JSON) -> Void

    init(rpc: RPCClient, taskID: String?, schedule: JSON, onChange: @escaping (JSON) -> Void) {
        self.rpc = rpc
        self.taskID = taskID
        self.schedule = schedule
        self.onChange = onChange
        super.init(style: .insetGrouped)
        title = String(localized: "Webhook")
    }

    required init?(coder: NSCoder) { fatalError() }
    override func viewDidLoad() {
        super.viewDidLoad()
        render()
    }

    private func render() {
        let signed = schedule["signature"] != .null
        let message = signed ? String(localized: "Signature verification is on.") : String(localized: "Signature verification is off.")
        var next = [Section(nil, [Row(message, symbol: signed ? "checkmark.shield" : "shield")],
                            footer: String(localized: "Use desktop or web for the webhook URL and signature settings."))]
        let filters = schedule["filters"].array ?? []
        var rows = filters.enumerated().map { index, raw in
            let filter = WebhookFilter(raw)
            let detail = filter.operation == "exists" ? filter.label : filter.label + " " + filter.value
            return Row(filter.path, detail: detail, accessory: .disclosure) { [weak self] in self?.editFilter(index) }
        }
        if filters.count < 16 {
            rows.append(Row(String(localized: "Add filter"), symbol: "plus", color: .systemBlue) { [weak self] in self?.editFilter(nil) })
        }
        next.append(Section(String(localized: "Filters"), rows,
                            footer: String(localized: "Every filter must match. Use paths such as body.action or headers.x-event.")))
        let age = schedule["maxDeliveryAgeMinutes"].int.map(String.init) ?? ""
        next.append(Section(String(localized: "Offline delivery"), [
            Row(String(localized: "Maximum age in minutes"), detail: age.isEmpty ? String(localized: "No limit") : age, accessory: .disclosure) { [weak self] in
                self?.field(String(localized: "Maximum age"), hint: String(localized: "Enter 1 to 1440 minutes. Leave empty for no limit."), value: age, number: true) { text in
                    if text.isEmpty { self?.schedule["maxDeliveryAgeMinutes"] = .null }
                    else if let value = Int(text), (1...1440).contains(value) { self?.schedule["maxDeliveryAgeMinutes"] = .number(Double(value)) }
                    else { return false }
                    return true
                }
            }
        ]))
        let dedupe = schedule["dedupe"]
        let window = dedupe["coalesceWindowSeconds"].int.map(String.init) ?? ""
        next.append(Section(String(localized: "Repeated requests"), [
            keyRow(String(localized: "Duplicate request key"), key: "replayKey", example: "{{headers.delivery-id}}"),
            keyRow(String(localized: "Group requests by"), key: "coalesceKey", example: "{{body.id}}"),
            Row(String(localized: "Group window in seconds"), detail: window.isEmpty ? "120" : window, accessory: .disclosure) { [weak self] in
                self?.field(String(localized: "Group window"), hint: String(localized: "Enter 10 to 3600 seconds. Leave empty for 120."), value: window, number: true) { text in
                    if text.isEmpty { self?.setDedupe("coalesceWindowSeconds", nil) }
                    else if let value = Int(text), (10...3600).contains(value) { self?.setDedupe("coalesceWindowSeconds", .number(Double(value))) }
                    else { return false }
                    return true
                }
            }
        ], footer: String(localized: "Duplicate keys run once in seven days. Grouping runs the latest matching request when the window closes.")))
        if let taskID {
            next.append(Section(nil, [Row(String(localized: "Recent deliveries"), symbol: "clock", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                navigationController?.pushViewController(WebhookDeliveries(rpc: rpc, id: taskID), animated: true)
            }]))
        }
        sections = next
    }

    private func editFilter(_ index: Int?) {
        let raw = index.map { schedule["filters"][$0] }
        let page = FilterEditor(raw: raw) { [weak self] value in
            guard let self else { return }
            var filters = schedule["filters"].array ?? []
            if let index {
                if let value { filters[index] = value } else { filters.remove(at: index) }
            } else if let value { filters.append(value) }
            schedule["filters"] = .array(filters)
            onChange(schedule)
            render()
        }
        present(UINavigationController(rootViewController: page), animated: true)
    }

    private func setDedupe(_ key: String, _ value: JSON?) {
        var fields = schedule["dedupe"].object ?? [:]
        fields[key] = value
        schedule["dedupe"] = .object(fields)
    }

    private func keyRow(_ title: String, key: String, example: String) -> Row {
        let value = schedule["dedupe"][key].string ?? ""
        return Row(title, detail: value.isEmpty ? String(localized: "Off") : value, accessory: .disclosure) { [weak self] in
            self?.field(title, hint: String(localized: "Use a request field such as \(example). Leave empty to turn off."), value: value) { text in
                guard WebhookSchedule.validKey(text) else { return false }
                self?.setDedupe(key, text.isEmpty ? nil : .string(text))
                return true
            }
        }
    }

    private func field(_ title: String, hint: String, value: String, number: Bool = false, invalid: Bool = false, apply: @escaping (String) -> Bool) {
        let message = invalid ? String(localized: "Check the value and try again.") + "\n" + hint : hint
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = value
            field.accessibilityLabel = title
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
            if number { field.keyboardType = .numberPad }
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Done"), style: .default) { [weak self, weak alert] _ in
            guard let self else { return }
            let text = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard apply(text) else {
                field(title, hint: hint, value: text, number: number, invalid: true, apply: apply)
                return
            }
            onChange(schedule)
            render()
        })
        present(alert, animated: true)
    }
}

private final class FilterEditor: UIViewController {
    private let path = UITextField()
    private let operation = UIButton(type: .system)
    private let value = UITextField()
    private let hint = UILabel()
    private var filter: WebhookFilter
    private let existing: Bool
    private let finish: (JSON?) -> Void

    init(raw: JSON?, finish: @escaping (JSON?) -> Void) {
        existing = raw != nil
        filter = WebhookFilter(raw ?? [:])
        self.finish = finish
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Request filter")
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            guard let self, let payload = filter.payload else { return }
            finish(payload)
            dismiss(animated: true)
        })
        path.placeholder = "body.action"
        path.accessibilityLabel = String(localized: "Request field")
        path.text = filter.path
        value.text = filter.value
        value.accessibilityLabel = String(localized: "Match value")
        for input in [path, value] {
            input.borderStyle = .roundedRect
            input.autocorrectionType = .no
            input.autocapitalizationType = .none
            input.smartDashesType = .no
            input.smartQuotesType = .no
            input.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            input.addTarget(self, action: #selector(update), for: .editingChanged)
        }
        operation.showsMenuAsPrimaryAction = true
        operation.contentHorizontalAlignment = .leading
        operation.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        hint.numberOfLines = 0
        hint.textColor = .secondaryLabel
        hint.font = .preferredFont(forTextStyle: .footnote)
        let stack = UIStackView(arrangedSubviews: [path, operation, value, hint])
        if existing {
            let remove = UIButton(type: .system, primaryAction: UIAction(title: String(localized: "Remove filter")) { [weak self] _ in
                self?.finish(nil)
                self?.dismiss(animated: true)
            })
            remove.tintColor = .systemRed
            stack.addArrangedSubview(remove)
        }
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.readableContentGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.readableContentGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16)
        ])
        updateMenu()
    }

    private func updateMenu() {
        operation.menu = UIMenu(children: WebhookFilter.operators.map { key, label in
            UIAction(title: label, state: key == filter.operation ? .on : .off) { [weak self] _ in
                self?.filter.operation = key
                self?.updateMenu()
            }
        })
        var config = UIButton.Configuration.plain()
        config.title = filter.label
        config.image = UIImage(systemName: "chevron.up.chevron.down")
        config.imagePlacement = .trailing
        config.imagePadding = 8
        operation.configuration = config
        value.isHidden = filter.operation == "exists"
        value.placeholder = filter.operation == "in" ? String(localized: "Values separated by commas") : String(localized: "Value")
        update()
    }

    @objc private func update() {
        filter.path = path.text ?? ""
        filter.value = value.text ?? ""
        navigationItem.rightBarButtonItem?.isEnabled = filter.payload != nil
        hint.text = String(localized: "Use a path under body, headers or query. Every filter must match.")
    }
}

private final class WebhookDeliveries: SettingsList {
    private let rpc: RPCClient
    private let id: String
    private var request: Task<Void, Never>?

    init(rpc: RPCClient, id: String) {
        self.rpc = rpc
        self.id = id
        super.init(style: .insetGrouped)
        title = String(localized: "Recent deliveries")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(load), for: .valueChanged)
        load()
    }

    @objc private func load() {
        request?.cancel()
        request = Task { [weak self, rpc, id] in
            do {
                let response = try await rpc.call("scheduledTasks.listWebhookDeliveries", ["id": .string(id), "acceptAnyOutcome": true])
                guard let self, !Task.isCancelled else { return }
                let rows = (response["deliveries"].array ?? []).map { entry in
                    let outcome = entry["outcome"].string?.replacingOccurrences(of: "_", with: " ").capitalized ?? ""
                    let size = ByteCountFormatter.string(fromByteCount: Int64(entry["bodyBytes"].int ?? 0), countStyle: .file)
                    let detail = [Self.date(entry["receivedAt"]), entry["method"].string, size].compactMap { $0 }.joined(separator: " · ")
                    return Row(outcome, detail: detail, symbol: entry["signatureVerified"].bool == true ? "checkmark.shield" : "clock")
                }
                sections = [Section(nil, rows.isEmpty ? [Row(String(localized: "No deliveries yet."), color: .secondaryLabel)] : rows)]
            } catch {
                guard !Task.isCancelled else { return }
                self?.failure(error.localizedDescription)
            }
            self?.refreshControl?.endRefreshing()
        }
    }
}
