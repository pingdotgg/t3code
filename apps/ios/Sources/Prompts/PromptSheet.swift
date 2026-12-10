import UIKit

final class PromptSheet: UIViewController, UITextViewDelegate {
    let prompt: ThreadPrompt
    let machine: String
    let draft: PromptDraft
    let enabled: Bool
    let allowsFiles: Bool
    var savePlan: ((_ path: String, _ markdown: String) async throws -> Void)?
    var openURL: ((URL) -> Void)?
    var openThread: ((String, String) -> Void)?
    var dismissFailedMove: (() -> Void)?
    var moveOptions: (() async throws -> [JSON])?
    var linkMachine: ((HandoffLink, PeerLinkAccess) async throws -> Void)?
    weak var requestWorkspace: WorkspaceController?
    var clearPrivateInput: (() -> Void)?
    private let submit: (ThreadPrompt.Response) async throws -> Void
    let stack = UIStackView()
    private let status = promptLabel("", style: .footnote)
    private(set) var submitting = false
    private var planView: UITextView?
    private var renderedWidth: CGFloat = 0
    private var planRender: Task<Void, Never>?

    init(prompt: ThreadPrompt, machine: String, draft: PromptDraft, enabled: Bool, allowsFiles: Bool,
         submit: @escaping (ThreadPrompt.Response) async throws -> Void) {
        self.prompt = prompt
        self.machine = machine
        self.draft = draft
        self.enabled = enabled && prompt.actionable
        self.allowsFiles = allowsFiles
        self.submit = submit
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        if prompt.kind == .secret || prompt.kind == .link {
            NotificationCenter.default.addObserver(self, selector: #selector(clearInput),
                                                   name: UIApplication.didEnterBackgroundNotification, object: nil)
        }
        defer { navigationItem.setTitle(title ?? prompt.title, machine: machine) }
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction {
            [weak self] _ in self?.dismiss(animated: true)
        })
        if prompt.kind == .plan {
            showPlan()
            return
        }
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        installContent(scroll)
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
        ])
        switch prompt.kind {
        case .secret: showSecretRequest(); return
        case .link: showLinkRequest(); return
        case .feedback: showFeedback(); return
        case .handoff: showMove(); return
        case .adopt: showAdoption(); return
        case .usage: showRecovery(); return
        default: break
        }
        if !enabled {
            let reason: String
            if prompt.item == .null {
                reason = String(localized: "Request details are unavailable. Load earlier messages and try again.")
            } else if !prompt.actionable {
                reason = prompt.request["responseCapability"]["reason"].string
                    ?? String(localized: "The agent can no longer receive this response. Restart the run to continue.")
            } else {
                reason = String(localized: "This connection cannot respond to requests.")
            }
            stack.addArrangedSubview(promptLabel(reason, color: .systemOrange))
        }
        if prompt.kind == .approval { showApproval() } else { showQuestions() }
    }

    private func installContent(_ content: UIScrollView) {
        status.textAlignment = .center
        status.isHidden = true
        status.setContentHuggingPriority(.required, for: .vertical)
        let body = UIStackView(arrangedSubviews: [status, content])
        body.axis = .vertical
        body.spacing = 8
        body.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(body)
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            body.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            body.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
    }

    func showStatus(_ message: String?) {
        status.text = message
        status.isHidden = message == nil
        if let message { UIAccessibility.post(notification: .announcement, argument: message) }
    }

    @objc private func clearInput() {
        clearPrivateInput?()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        clearInput()
    }

    private func showApproval() {
        let item = prompt.item
        let hooks = item["pushHooks"]
        if let branch = hooks["branch"].string {
            stack.addArrangedSubview(promptLabel(String(localized: "Run this repository’s push hooks?"), style: .headline))
            addCode(branch, label: String(localized: "Branch"))
            for file in hooks["files"].array ?? [] {
                if let path = file.string { addCode(path, label: String(localized: "Hook file")) }
            }
            for hook in hooks["commands"].array ?? [] {
                if let command = hook["command"].string { addCode(command, label: hook["name"].string) }
            }
        } else {
            let name = item["appName"].string ?? prompt.request["kind"].string?.replacingOccurrences(of: "-", with: " ").capitalized
            if let name { stack.addArrangedSubview(promptLabel(visibleApprovalText(name), style: .headline)) }
            if let text = item["prompt"].string { addCode(text) }
        }
        if let reason = item["reason"].string {
            stack.addArrangedSubview(promptLabel(visibleApprovalText(reason), color: .systemOrange))
        }
        if let reason = item["fullAccessOverride"].string {
            let explanation = reason == "ask_rule"
                ? String(localized: "A rule in the agent’s settings requires approval even with full access.")
                : String(localized: "The agent requires approval for this action even with full access.")
            stack.addArrangedSubview(promptLabel(explanation, style: .footnote, color: .secondaryLabel))
        }
        guard enabled else { return }
        let options: [JSON] = item["options"].array ?? [
            ["decision": "accept", "label": .string(String(localized: "Allow once"))],
            ["decision": "acceptForSession", "label": .string(String(localized: "Allow for this session"))],
            ["decision": "decline", "label": .string(String(localized: "Decline"))],
        ]
        for option in options {
            guard let decision = option["decision"].string, let label = option["label"].string else { continue }
            if let warning = option["warning"].string {
                stack.addArrangedSubview(promptLabel(visibleApprovalText(warning), style: .footnote, color: .systemOrange))
            }
            if decision == "decline", prompt.request["responseCapability"]["supportsFeedback"].bool == true {
                let hint = String(localized: "Feedback if you decline (optional)")
                stack.addArrangedSubview(promptLabel(hint, style: .subheadline, color: .secondaryLabel))
                stack.addArrangedSubview(PromptEditor(label: hint, text: draft.feedback) { [draft] in draft.feedback = $0 })
            }
            let button = promptButton(visibleApprovalText(label), primary: decision == "accept") { [weak self] in
                guard let self else { return }
                let feedback = self.draft.feedback.trimmingCharacters(in: .whitespacesAndNewlines)
                self.send(.approve(decision, feedback: decision == "decline" && !feedback.isEmpty ? feedback : nil))
            }
            if decision == "decline" || decision == "cancel" { button.tintColor = .systemRed }
            stack.addArrangedSubview(button)
        }
    }

    private func addCode(_ text: String, label: String? = nil) {
        if let label {
            stack.addArrangedSubview(promptLabel(visibleApprovalText(label), style: .caption1, color: .secondaryLabel))
        }
        let code = readableText(visibleApprovalText(text))
        code.isScrollEnabled = text.utf8.count > 4_096
        if code.isScrollEnabled { code.heightAnchor.constraint(equalToConstant: 280).isActive = true }
        code.font = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 15, style: .callout)
        code.adjustsFontForContentSizeCategory = true
        code.textColor = .label
        stack.addArrangedSubview(code)
    }

    func readableText(_ text: String, style: UIFont.TextStyle = .body) -> UITextView {
        let reader = UITextView()
        reader.backgroundColor = .clear
        reader.isEditable = false
        reader.isScrollEnabled = false
        reader.textContainerInset = .zero
        reader.textContainer.lineFragmentPadding = 0
        reader.font = ReadingSizes.current.font(style, for: traitCollection.preferredContentSizeCategory)
        reader.adjustsFontForContentSizeCategory = true
        reader.textColor = .label
        reader.delegate = self
        reader.dataDetectorTypes = [.link]
        reader.text = text
        return reader
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto", "t3-thread", "t3-file", "file"].contains(scheme),
              url.user == nil, url.password == nil, let openURL else { return nil }
        return UIAction { [weak self] _ in self?.dismiss(animated: true) { openURL(url) } }
    }

    func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem,
                  defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
        guard case .link(let url) = textItem.content else { return nil }
        let copy = UIAction(title: String(localized: "Copy link"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.url = url
        }
        return .init(menu: UIMenu(children: [copy]))
    }

    private var answers: [String: JSON]? {
        PromptAnswer.collect(prompt.item["questions"].array ?? [], drafts: draft.answers,
                             withFiles: Set(draft.files.filter { !$0.value.isEmpty }.keys))
    }

    private func showQuestions() {
        for question in prompt.item["questions"].array ?? [] {
            guard let id = question["id"].string else { continue }
            let field = QuestionView(question: question, id: id, owner: self)
            stack.addArrangedSubview(field)
            stack.setCustomSpacing(28, after: field)
        }
        guard enabled else { return }
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: String(localized: "Send"), style: .done, target: self, action: #selector(sendAnswers)
        )
        if prompt.request["responseCapability"]["type"].string == "message" {
            let dismiss = promptButton(String(localized: "Dismiss without answering")) { [weak self] in
                guard let self, draft.importing.isEmpty else { return }
                do { try draft.moveFiles() }
                catch { showError(error); return }
                for case let field as QuestionView in stack.arrangedSubviews { field.refreshFiles() }
                send(.dismiss)
            }
            stack.addArrangedSubview(dismiss)
        }
        refreshSend()
    }

    func refreshSend() {
        let busy = submitting || !draft.importing.isEmpty
        navigationController?.isModalInPresentation = busy
        navigationItem.leftBarButtonItem?.isEnabled = !busy
        navigationItem.rightBarButtonItem?.isEnabled = !busy && answers != nil
    }

    @objc private func sendAnswers() {
        if let answers { send(.answer(answers)) }
    }

    private func showPlan() {
        let text = prompt.item["markdown"].string ?? ""
        let reader = UITextView()
        reader.isEditable = false
        reader.delegate = self
        reader.backgroundColor = .clear
        reader.textContainerInset = UIEdgeInsets(top: 10, left: 15, bottom: 32, right: 15)
        installContent(reader)
        planView = reader
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (sheet: PromptSheet, _) in
            sheet.renderedWidth = 0
            sheet.view.setNeedsLayout()
        }
        var actions = [UIAction(title: String(localized: "Copy plan"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
            UIPasteboard.general.string = text
            self?.showStatus(String(localized: "Plan copied"))
        }]
        if savePlan != nil {
            actions.append(UIAction(title: String(localized: "Save to workspace…"), image: UIImage(systemName: "folder")) {
                [weak self] _ in self?.choosePlanPath(markdown: text)
            })
        }
        actions.append(UIAction(title: String(localized: "Share…"), image: UIImage(systemName: "square.and.arrow.up")) {
            [weak self] _ in
            guard let self else { return }
            let share = UIActivityViewController(activityItems: [text], applicationActivities: nil)
            share.popoverPresentationController?.barButtonItem = self.navigationItem.rightBarButtonItems?.last
            self.present(share, animated: true)
        })
        let menu = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: actions))
        menu.accessibilityLabel = String(localized: "Plan actions")
        navigationItem.rightBarButtonItems = [menu]
        if enabled && !text.isEmpty {
            title = String(localized: "Plan")
            let implement = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Implement")) {
                [weak self] _ in self?.send(.implement("Implement this plan.\n\n" + text))
            })
            navigationItem.rightBarButtonItems = [implement, menu]
        }
    }

    private func choosePlanPath(markdown: String) {
        guard let savePlan else { return }
        let alert = UIAlertController(
            title: String(localized: "Save plan to workspace"),
            message: String(localized: "Choose a new file in an existing workspace folder. If the server cannot create it, use Copy plan or Share."),
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.text = "plan.md"
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.accessibilityLabel = String(localized: "File path")
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert] _ in
            guard let self, let path = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !path.isEmpty else { return }
            self.setSubmitting(true, message: String(localized: "Saving…"))
            Task {
                do {
                    try await savePlan(path, markdown)
                    self.setSubmitting(false, message: String(localized: "Saved \(path)"))
                } catch {
                    self.setSubmitting(false)
                    self.showError(error)
                }
            }
        })
        present(alert, animated: true)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let reader = planView, let markdown = prompt.item["markdown"].string else { return }
        let width = reader.bounds.width - 40
        guard width > 0, width != renderedWidth else { return }
        renderedWidth = width
        let category = traitCollection.preferredContentSizeCategory
        planRender?.cancel()
        planRender = Task.detached(priority: .userInitiated) { [weak self] in
            let text = ChatMarkdown.render(markdown, category: category, width: width)
            await self?.displayPlan(text)
        }
    }

    private func displayPlan(_ text: NSAttributedString) {
        guard !Task.isCancelled else { return }
        planView?.attributedText = text
    }

    func send(_ response: ThreadPrompt.Response) {
        guard enabled, !submitting, draft.importing.isEmpty else { return }
        clearInput()
        view.endEditing(true)
        setSubmitting(true)
        Task {
            do {
                try await submit(response)
                if presentingViewController != nil { dismiss(animated: true) }
            } catch {
                setSubmitting(false)
                if presentingViewController != nil { showError(error) }
            }
        }
    }

    func setSubmitting(_ busy: Bool, message: String? = nil) {
        submitting = busy
        navigationController?.isModalInPresentation = busy
        showStatus(message ?? (busy ? String(localized: "Sending…") : nil))
        navigationItem.leftBarButtonItem?.isEnabled = !busy
        navigationItem.rightBarButtonItems?.forEach { $0.isEnabled = !busy }
        stack.isUserInteractionEnabled = !busy
        if prompt.kind == .questions { refreshSend() }
    }

    func showError(_ error: Error) {
        let safe = (error as? PrivateRequestFailure) ?? .answer
        let message = prompt.kind == .secret || prompt.kind == .link ? safe.localizedDescription : error.localizedDescription
        let alert = UIAlertController(title: String(localized: "Could not complete request"),
                                      message: message,
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        present(alert, animated: true)
    }
}
