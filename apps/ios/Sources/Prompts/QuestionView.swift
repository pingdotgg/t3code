import UIKit

func promptLabel(_ text: String, style: UIFont.TextStyle = .body, color: UIColor = .label) -> UILabel {
    let label = UILabel()
    label.text = text
    label.textColor = color
    label.font = .preferredFont(forTextStyle: style)
    label.adjustsFontForContentSizeCategory = true
    label.numberOfLines = 0
    return label
}

func promptButton(_ text: String, primary: Bool = false, action: @escaping () -> Void) -> UIButton {
    var config: UIButton.Configuration = primary ? .filled() : .gray()
    config.title = text
    config.titleLineBreakMode = .byWordWrapping
    config.buttonSize = .large
    let button = UIButton(configuration: config)
    button.addAction(UIAction { _ in action() }, for: .touchUpInside)
    button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    return button
}

final class PromptEditor: UITextView, UITextViewDelegate {
    private let change: (String) -> Void

    init(label: String, text: String, change: @escaping (String) -> Void) {
        self.change = change
        super.init(frame: .zero, textContainer: nil)
        self.text = text
        accessibilityLabel = label
        isScrollEnabled = false
        font = .preferredFont(forTextStyle: .body)
        adjustsFontForContentSizeCategory = true
        textColor = .label
        backgroundColor = .secondarySystemBackground
        textContainerInset = UIEdgeInsets(top: 12, left: 8, bottom: 12, right: 8)
        layer.cornerRadius = 12
        layer.cornerCurve = .continuous
        heightAnchor.constraint(greaterThanOrEqualToConstant: 50).isActive = true
        delegate = self
    }

    required init?(coder: NSCoder) { fatalError() }

    func textViewDidChange(_ textView: UITextView) { change(textView.text) }
}

final class QuestionView: UIStackView {
    private let id: String
    private let multiple: Bool
    private let draft: PromptDraft
    private weak var owner: PromptSheet?
    private var choices: [(value: String, button: UIButton)] = []
    private var editor: PromptEditor?
    private let picker = AttachmentPicker()
    private let files = UIStackView()

    init(question: JSON, id: String, owner: PromptSheet) {
        self.id = id
        multiple = question["multiSelect"].bool == true
        draft = owner.draft
        self.owner = owner
        super.init(frame: .zero)
        axis = .vertical
        spacing = 8
        let title = question["question"].string ?? question["header"].string ?? id
        let heading = owner.readableText(title, style: .headline)
        heading.accessibilityTraits.insert(.header)
        addArrangedSubview(heading)
        if multiple, let min = question["minSelections"].int {
            addArrangedSubview(promptLabel(String(localized: "Select at least \(min)"), style: .subheadline, color: .secondaryLabel))
        } else if question["required"].bool == false {
            addArrangedSubview(promptLabel(String(localized: "Optional"), style: .subheadline, color: .secondaryLabel))
        } else if multiple {
            addArrangedSubview(promptLabel(String(localized: "Select all that apply"), style: .subheadline, color: .secondaryLabel))
        }
        for option in question["options"].array ?? [] {
            guard let label = option["label"].string else { continue }
            let value = option["value"].string ?? label
            var config = UIButton.Configuration.plain()
            config.title = label
            let details = [option["description"].string, option["preview"].string]
                .compactMap { $0 }.filter { !$0.isEmpty && $0 != label }
            config.subtitle = details.isEmpty ? nil : details.joined(separator: "\n")
            config.titleLineBreakMode = .byWordWrapping
            config.subtitleLineBreakMode = .byWordWrapping
            config.titleAlignment = .leading
            config.titlePadding = 4
            config.imagePadding = 12
            config.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 0, bottom: 10, trailing: 0)
            let button = UIButton(configuration: config)
            button.addAction(UIAction { [weak self] _ in self?.select(value) }, for: .touchUpInside)
            button.contentHorizontalAlignment = .leading
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            button.isEnabled = owner.enabled
            addArrangedSubview(button)
            choices.append((value, button))
        }
        refreshChoices()
        let requiresChoices = multiple && question["required"].bool == true && question["minSelections"].int != nil
        guard owner.enabled, question["allowCustomAnswer"].bool != false else { return }
        if !requiresChoices {
            let hint = choices.isEmpty ? String(localized: "Your answer") : String(localized: "Or write your own answer")
            if !choices.isEmpty { addArrangedSubview(promptLabel(hint, style: .subheadline, color: .secondaryLabel)) }
            let text = draft.answers[id]?.text ?? question["initialAnswer"].string ?? ""
            let input = PromptEditor(label: "\(title) · \(hint)", text: text) { [weak self] value in
                guard let self else { return }
                self.draft.answers[id] = PromptAnswer(text: value)
                self.refreshChoices()
            }
            editor = input
            addArrangedSubview(input)
        }
        if owner.allowsFiles { addFilePicker() }
    }

    required init(coder: NSCoder) { fatalError() }

    private func select(_ value: String) {
        guard !draft.importing.contains(id) else { return }
        do { try draft.moveFiles(for: id) }
        catch { owner?.showError(error); return }
        refreshFiles()
        editor?.resignFirstResponder()
        editor?.text = ""
        draft.answers[id, default: PromptAnswer()].select(value, multiple: multiple)
        refreshChoices()
    }

    private func refreshChoices() {
        for (value, button) in choices {
            let checked = draft.answers[id]?.choices.contains(value) == true
            let symbol = multiple ? (checked ? "checkmark.square.fill" : "square")
                                  : (checked ? "checkmark.circle.fill" : "circle")
            if checked { button.accessibilityTraits.insert(.selected) }
            else { button.accessibilityTraits.remove(.selected) }
            button.configuration?.image = UIImage(systemName: symbol)
            button.configuration?.baseForegroundColor = checked ? .systemBlue : .label
        }
        owner?.refreshSend()
    }

    private func addFilePicker() {
        picker.onBusy = { [weak self, draft, id] busy in
            draft.setImporting(busy, for: id)
            self?.choices.forEach { $0.button.isEnabled = !busy }
            self?.owner?.refreshSend()
        }
        picker.onPick = { [weak self, draft, id] result in
            switch result {
            case .success(let file):
                draft.files[id, default: []].append(file)
                self?.refreshFiles()
            case .failure(let error):
                self?.owner?.showError(error)
            }
        }
        files.axis = .vertical
        addArrangedSubview(files)
        refreshFiles()
        let attach = UIButton(type: .system)
        var config = UIButton.Configuration.plain()
        config.title = String(localized: "Attach")
        config.image = UIImage(systemName: "paperclip")
        config.imagePadding = 6
        attach.configuration = config
        attach.contentHorizontalAlignment = .leading
        attach.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        attach.showsMenuAsPrimaryAction = true
        attach.menu = UIMenu(children: [
            UIAction(title: String(localized: "Photos"), image: UIImage(systemName: "photo")) { [weak self] _ in
                if let self, let owner = self.owner { self.picker.photos(from: owner) }
            },
            UIAction(title: String(localized: "Files"), image: UIImage(systemName: "folder")) { [weak self] _ in
                if let self, let owner = self.owner { self.picker.files(from: owner) }
            },
        ])
        addArrangedSubview(attach)
    }

    func refreshFiles() {
        for row in files.arrangedSubviews { row.removeFromSuperview() }
        for file in draft.files[id] ?? [] {
            let remove = promptButton(file.name) { [weak self] in
                guard let self else { return }
                self.draft.files[self.id]?.removeAll { $0.id == file.id }
                file.remove()
                self.refreshFiles()
            }
            remove.configuration?.image = UIImage(systemName: "xmark.circle")
            remove.configuration?.imagePadding = 8
            remove.accessibilityLabel = String(localized: "Remove \(file.name)")
            files.addArrangedSubview(remove)
        }
        files.isHidden = files.arrangedSubviews.isEmpty
        owner?.refreshSend()
    }
}
