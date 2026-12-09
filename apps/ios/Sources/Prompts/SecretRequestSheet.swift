import SafariServices
import UIKit

struct SecretSource: Equatable, Sendable {
    let id: String
    let label: String
    private let account: String

    static func configured(in config: JSON) -> [Self] {
        guard config["secretRequestReferences"] == true,
              let providers = config["settings"]["secretProviders"].object else { return [] }
        return providers.compactMap { id, provider -> Self? in
            guard provider["kind"] == "one_password", let label = provider["label"].string, !label.isEmpty,
                  id.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9_-]{0,63}/#) != nil,
                  let account = provider["config"]["account"].string,
                  account.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9._-]{0,252}/#) != nil else { return nil }
            return Self(id: id, label: label, account: account)
        }.sorted { $0.id < $1.id }
    }

    // Match the 1Password driver's path grammar before sending a reference to the host.
    static func accepts(_ path: String) -> Bool {
        guard path.utf8.count <= 1024 else { return false }
        return path.wholeMatch(of: #/op:/(?:/[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?){3,4}(?:\?[a-z-]+=[A-Za-z0-9_-]+)?/#) != nil
    }
}

extension WorkspaceController {
    var secretSources: [SecretSource] {
        guard catalogReady, environment.permissions.contains("providers:manage") else { return [] }
        return catalog?.secretSources ?? []
    }
}

// Values never enter PromptDraft. The only wire representation is the private answer RPC.
enum SecretAnswer {
    case save([String])
    case reference(SecretSource, String)
    case decline

    func payload(for prompt: ThreadPrompt, sources: [SecretSource]) throws -> JSON {
        let item = prompt.item
        guard prompt.kind == .secret, prompt.actionable, item["type"] == "secret_request", item["secretStatus"] == "pending",
              item["threadId"].string == prompt.threadID, item["id"].string == prompt.id,
              item["requestFromOtherThread"] != true else { throw CancellationError() }
        let answer: JSON
        switch self {
        case .decline:
            answer = ["type": "decline"]
        case .reference(let source, let path):
            guard item["delivery"] == .null || item["delivery"] == "file",
                  item["fields"] == .null, sources.contains(source), SecretSource.accepts(path) else { throw CancellationError() }
            answer = ["type": "reference", "reference": ["provider": .string(source.id), "reference": .string(path)]]
        case .save(let values):
            let trimmed = values.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            guard item["delivery"] == .null || item["delivery"] == "file",
                  !trimmed.isEmpty, !trimmed.contains("") else { throw CancellationError() }
            if item["fields"] == .null {
                guard trimmed.count == 1 else { throw CancellationError() }
                answer = ["type": "save", "secret": .string(trimmed[0])]
            } else {
                guard let fields = item["fields"].array, fields.count == trimmed.count else { throw CancellationError() }
                var named: [String: JSON] = [:]
                for (field, value) in zip(fields, trimmed) {
                    guard let key = field["name"].string, !key.isEmpty, named[key] == nil else { throw CancellationError() }
                    named[key] = .string(value)
                }
                answer = ["type": "save", "values": .object(named)]
            }
        }
        return ["threadId": .string(prompt.threadID), "turnItemId": .string(prompt.id), "answer": answer]
    }
}

extension PromptSheet {
    func showSecretRequest() {
        let item = prompt.item
        let title = visibleApprovalText(item["label"].string ?? prompt.title)
        stack.addArrangedSubview(promptLabel(title, style: .headline))
        let reason = item["reason"].string ?? ""
        if !reason.isEmpty { stack.addArrangedSubview(promptLabel(visibleApprovalText(reason))) }
        if let url = Self.secretPage(item), let host = url.host {
            stack.addArrangedSubview(promptButton(String(localized: "Open \(host)")) { [weak self] in
                self?.present(SFSafariViewController(url: url), animated: true)
            })
        }
        guard enabled else {
            stack.addArrangedSubview(promptLabel(String(localized: "This connection cannot answer the request.")))
            return
        }
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Decline"), primaryAction: UIAction {
            [weak self] _ in self?.send(.secret(.decline))
        })
        let file = item["delivery"] == "file"
        guard file || item["delivery"] == .null else { return }
        let note = file ? String(localized: "Kept out of chat. This agent’s commands can read the private files for 24 hours.")
            : String(localized: "Stored securely on \(visibleApprovalText(machine)). The agent does not see the value.")
        stack.addArrangedSubview(promptLabel(note, style: .footnote, color: file ? .systemOrange : .secondaryLabel))
        let form = SecretRequestForm(sheet: self, title: title)
        clearPrivateInput = { [weak form] in form?.clear() }
        stack.addArrangedSubview(form)
    }

    static func secretPage(_ item: JSON) -> URL? {
        let url: URL?
        if let address = item["url"].string {
            url = URL(string: address)
        } else {
            guard let text = item["reason"].string, text.contains("://"),
                  let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return nil }
            let links = Set(detector.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap(\.url))
            url = links.count == 1 ? links.first : nil
        }
        guard let url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }
}

private final class SecretRequestForm: UIStackView, UITextFieldDelegate {
    private weak var sheet: PromptSheet?
    private var inputs: [UITextField] = []
    private var source: SecretSource?
    private lazy var save = promptButton(String(localized: "Save securely"), primary: true) { [weak self] in self?.submit() }

    init(sheet: PromptSheet, title: String) {
        self.sheet = sheet
        super.init(frame: .zero)
        axis = .vertical
        spacing = 10
        let item = sheet.prompt.item
        if item["fields"] == .null {
            let sources = sheet.requestWorkspace?.secretSources ?? []
            let hint = item["placeholder"].string ?? String(localized: "Paste the secret")
            if !sources.isEmpty {
                let picker = UIButton(configuration: .gray())
                picker.showsMenuAsPrimaryAction = true
                picker.changesSelectionAsPrimaryAction = true
                picker.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
                let options: [SecretSource?] = [nil] + sources
                picker.menu = UIMenu(options: .singleSelection, children: options.map { candidate in
                    let name = candidate.map { visibleApprovalText($0.label) } ?? String(localized: "Value")
                    let action = UIAction(title: name, state: candidate == nil ? .on : .off) { [weak self] _ in
                        guard let self, candidate != source, let input = inputs.first else { return }
                        source = candidate
                        input.text = nil
                        input.placeholder = candidate == nil ? visibleApprovalText(hint) : "op://vault/item/field"
                        input.isSecureTextEntry = candidate == nil
                        update()
                    }
                    action.subtitle = candidate?.id
                    return action
                })
                addArrangedSubview(picker)
            }
            addField(title, placeholder: hint, masked: true)
        } else if let fields = item["fields"].array {
            for field in fields {
                guard let name = field["label"].string else { return }
                let label = visibleApprovalText(name)
                addArrangedSubview(promptLabel(label, style: .headline))
                addField(label, placeholder: field["placeholder"].string ?? "", masked: field["secret"] != false)
            }
        }
        inputs.last?.returnKeyType = .done
        addArrangedSubview(save)
        update()
    }

    required init(coder: NSCoder) { fatalError() }

    private func addField(_ label: String, placeholder: String, masked: Bool) {
        let field = UITextField()
        field.accessibilityLabel = label
        field.placeholder = visibleApprovalText(placeholder)
        field.borderStyle = .roundedRect
        field.backgroundColor = .secondarySystemBackground
        field.isSecureTextEntry = masked
        field.textContentType = .oneTimeCode
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.writingToolsBehavior = .none
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.returnKeyType = .next
        field.delegate = self
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
        field.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
        inputs.append(field)
        addArrangedSubview(field)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if let index = inputs.firstIndex(of: textField), index + 1 < inputs.count {
            inputs[index + 1].becomeFirstResponder()
        } else {
            textField.resignFirstResponder()
        }
        return false
    }

    func clear() {
        inputs.forEach { $0.text = nil }
        update()
    }

    private func update() {
        save.isEnabled = !inputs.isEmpty && inputs.allSatisfy { $0.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
    }

    private func submit() {
        guard save.isEnabled, let sheet else { return }
        let answer: SecretAnswer
        if let source {
            let path = inputs[0].text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard SecretSource.accepts(path) else {
                let title = String(localized: "Use a 1Password reference like op://vault/item/field.")
                let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                sheet.present(alert, animated: true)
                return
            }
            answer = .reference(source, path)
        } else {
            answer = .save(inputs.map { $0.text ?? "" })
        }
        sheet.send(.secret(answer))
    }
}
