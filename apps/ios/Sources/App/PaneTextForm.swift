import UIKit

// An alert with a text field cannot follow a pane when the cover unfolds.
final class PaneTextForm: UITableViewController {
    let field = ProjectField()
    var isValid: (String) -> Bool = { !$0.isEmpty }
    var validationError: ((String) -> String?)?
    var alternative: (title: String, submit: (String) -> Void)?
    private let notice = UILabel()
    private let message: String?
    private let action: String
    private let submit: (String) -> Void
    private var text: String { (field.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    init(_ title: String, message: String? = nil, value: String? = nil, placeholder: String? = nil,
         action: String = String(localized: "Done"), submit: @escaping (String) -> Void) {
        self.message = message
        self.action = action
        self.submit = submit
        super.init(style: .insetGrouped)
        self.title = title
        field.text = value
        field.placeholder = placeholder
        field.accessibilityLabel = placeholder ?? title
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        notice.font = .preferredFont(forTextStyle: .footnote)
        notice.adjustsFontForContentSizeCategory = true
        notice.numberOfLines = 0
        notice.textColor = .systemOrange
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        if alternative == nil {
            navigationItem.rightBarButtonItem = UIBarButtonItem(title: action, primaryAction: UIAction { [weak self] _ in
                self?.finish()
            })
            field.addAction(UIAction { [weak self] _ in self?.validate() }, for: .editingChanged)
            validate()
        }
        field.addAction(UIAction { [weak self] _ in self?.finish() }, for: .editingDidEndOnExit)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        field.becomeFirstResponder()
    }

    private func validate() {
        let error = validationError?(text)
        navigationItem.rightBarButtonItem?.isEnabled = isValid(text) && error == nil
        guard notice.text != error else { return }
        notice.text = error
        notice.isHidden = error == nil
        if notice.window != nil { tableView.performBatchUpdates(nil) }
    }

    private func finish(alternate: Bool = false) {
        let value = text
        guard !isBeingDismissed, navigationController?.isBeingDismissed == false,
              isValid(value), validationError?(value) == nil else { return }
        let apply = alternate ? alternative?.submit : submit
        dismiss(animated: true) { apply?(value) }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        alternative == nil ? 1 : 3
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? { message }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.row == 0 {
            let stack = UIStackView(arrangedSubviews: [field, notice])
            stack.axis = .vertical
            stack.spacing = 6
            notice.isHidden = notice.text == nil
            let cell = ProjectFormCell(stack)
            cell.backgroundColor = .secondarySystemGroupedBackground
            return cell
        }
        let cell = UITableViewCell()
        var content = cell.defaultContentConfiguration()
        content.text = indexPath.row == 1 ? action : alternative?.title
        content.textProperties.color = view.tintColor
        cell.contentConfiguration = content
        cell.accessibilityTraits = .button
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.row == 0 { field.becomeFirstResponder() }
        else { finish(alternate: indexPath.row == 2) }
    }
}
