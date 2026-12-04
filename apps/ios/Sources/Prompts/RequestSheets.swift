import UIKit

extension PromptSheet {
    func showFeedback() {
        let pending = prompt.item["feedbackStatus"] == "pending"
        let include = UISwitch()
        let report = prompt.item["preview"]
        if pending {
            stack.addArrangedSubview(promptLabel(String(localized: "Review what the T3 team will receive. Sending is optional.")))
        }
        for (field, label) in [
            ("kind", String(localized: "Category")), ("subject", String(localized: "Subject")),
            ("expected", String(localized: "Expected")), ("actual", String(localized: "What happened")),
            ("workaround", String(localized: "Workaround")),
        ] {
            guard let text = report[field].string, !text.isEmpty else { continue }
            stack.addArrangedSubview(promptLabel(label, style: .headline))
            stack.addArrangedSubview(readableText(text))
        }
        let trace = readableText("", style: .footnote)
        trace.dataDetectorTypes = []
        trace.font = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
        trace.isScrollEnabled = true
        trace.heightAnchor.constraint(equalToConstant: 260).isActive = true
        let sendButton = promptButton(String(localized: "Send to the T3 team"), primary: true) { [weak self] in
            self?.send(.feedback(send: true, includeConversation: include.isOn))
        }
        let update = { [weak self, weak include, weak trace, weak sendButton] in
            guard let self, let trace else { return }
            let value = self.prompt.feedbackPreview(includingConversation: include?.isOn == true)["trace"]
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            if let data = try? encoder.encode(value) {
                trace.text = String(decoding: data, as: UTF8.self)
                trace.setContentOffset(.zero, animated: false)
                sendButton?.isEnabled = true
            } else {
                trace.text = String(localized: "Could not display the report.")
                sendButton?.isEnabled = false
            }
        }
        if pending, prompt.item["conversationTrace"] != .null {
            let title = String(localized: "Include conversation text")
            include.accessibilityLabel = title
            include.isEnabled = enabled
            include.addAction(UIAction { _ in update() }, for: .valueChanged)
            let row = UIStackView(arrangedSubviews: [promptLabel(title), include])
            row.spacing = 12
            stack.addArrangedSubview(row)
        }
        if report["trace"] != .null || prompt.item["conversationTrace"] != .null {
            stack.addArrangedSubview(promptLabel(String(localized: "Activity included in the report"), style: .headline))
            stack.addArrangedSubview(trace)
            update()
        }
        if enabled {
            stack.addArrangedSubview(sendButton)
            stack.addArrangedSubview(promptButton(String(localized: "Don’t send")) { [weak self] in
                self?.send(.feedback(send: false, includeConversation: false))
            })
        } else if pending {
            stack.addArrangedSubview(promptLabel(String(localized: "This connection cannot answer the request.")))
        }
    }

    func showRecovery() {
        let recovery = LimitRecovery(prompt.item)
        let code = prompt.item["lastErrorCode"].string
        if code == LimitRecovery.personal || code == LimitRecovery.workspace {
            title = String(localized: "ChatGPT usage limit reached")
        }
        if code == LimitRecovery.workspace {
            stack.addArrangedSubview(promptLabel(String(localized: "Ask your workspace admin to increase your ChatGPT usage limit.")))
            stack.addArrangedSubview(promptButton(String(localized: "Copy request for admin")) { [weak self] in
                UIPasteboard.general.string = LimitRecovery.adminRequest
                self?.navigationItem.prompt = String(localized: "Request copied")
            })
        } else if code == LimitRecovery.personal {
            stack.addArrangedSubview(promptLabel(String(localized: "Review Usage in ChatGPT settings.")))
        }
        guard let reset = recovery.reset else {
            stack.addArrangedSubview(promptLabel(String(localized: "The provider did not report a reset time. Retry when your limit resets.")))
            return
        }
        let passed = reset <= Date()
        let resumeAt = max(reset, prompt.item["snoozedUntil"].workspaceDate ?? reset)
        if recovery.resumes && resumeAt > Date() {
            stack.addArrangedSubview(promptLabel(String(localized: "Resumes \(resumeAt.formatted(date: .abbreviated, time: .shortened)).")))
        } else {
            let date = reset.formatted(date: .abbreviated, time: .shortened)
            stack.addArrangedSubview(promptLabel(passed ? String(localized: "Reset \(date).") : String(localized: "Resets \(date).")))
        }
        guard enabled, recovery.canSchedule else { return }
        let resume = recovery.resumes ? String(localized: "Cancel auto-resume")
            : passed ? String(localized: "Resume now") : String(localized: "Resume at reset")
        stack.addArrangedSubview(promptButton(resume, primary: true) { [weak self] in
            self?.send(.recovery(recovery.update(resume: true)))
        })
        if !passed {
            let snooze = recovery.snoozed ? String(localized: "Wake now") : String(localized: "Snooze until reset")
            stack.addArrangedSubview(promptButton(snooze) { [weak self] in
                self?.send(.recovery(recovery.update(resume: false)))
            })
        }
    }

    func showMove() {
        let item = prompt.item
        let machine = item["label"].string ?? String(localized: "another machine")
        switch item["state"].string {
        case "departed":
            stack.addArrangedSubview(promptLabel(String(localized: "This copy is read-only.")))
            if let environment = item["environmentId"].string, let thread = item["threadId"].string, let openThread {
                stack.addArrangedSubview(promptButton(String(localized: "Open on \(machine)"), primary: true) { [weak self] in
                    self?.dismiss(animated: true) { openThread(environment, thread) }
                })
            }
            return
        case "pending":
            stack.addArrangedSubview(promptLabel(String(localized: "This thread will move to \(machine) when the turn ends.")))
            if enabled {
                stack.addArrangedSubview(promptButton(String(localized: "Keep it here")) { [weak self] in self?.send(.cancelMove) })
            }
            return
        case "departing":
            stack.addArrangedSubview(promptLabel(String(localized: "Moving this thread to \(machine).")))
            return
        case "failed":
            if let error = item["lastError"].string { stack.addArrangedSubview(promptLabel(error, color: .systemOrange)) }
            stack.addArrangedSubview(promptButton(String(localized: "Dismiss")) { [weak self] in self?.dismissFailedMove?() })
        default: break
        }

        guard enabled, let moveOptions else {
            stack.addArrangedSubview(promptLabel(String(localized: "This thread cannot move right now.")))
            return
        }
        stack.addArrangedSubview(promptLabel(String(localized: "The destination gets this conversation, unpushed commits, and uncommitted changes. This copy becomes read-only.")))
        if let continuation = item["continuationPrompt"].string, !continuation.isEmpty {
            stack.addArrangedSubview(promptLabel(String(localized: "Instructions after the move"), style: .headline))
            stack.addArrangedSubview(readableText(continuation))
        }
        if item["type"] == "handoff_request" {
            stack.addArrangedSubview(promptButton(String(localized: "Decline move")) { [weak self] in self?.send(.cancelMove) })
        }
        let status = promptLabel(String(localized: "Loading linked machines…"), color: .secondaryLabel)
        stack.addArrangedSubview(status)
        Task { [weak self] in
            do {
                let options = try await moveOptions()
                guard let self else { return }
                status.text = options.isEmpty ? String(localized: "No linked machines. Link one on desktop or web.") : nil
                status.isHidden = !options.isEmpty
                for option in options { self.addDestination(option) }
            } catch {
                status.text = error.localizedDescription
            }
        }
    }

    private func addDestination(_ option: JSON) {
        guard let environment = option["environmentId"].string, let label = option["label"].string else { return }
        let title = prompt.item["environmentId"].string == environment ? String(localized: "\(label) (suggested)") : label
        stack.addArrangedSubview(promptLabel(title, style: .headline))
        if let reason = option["reason"].string { stack.addArrangedSubview(promptLabel(reason, color: .secondaryLabel)) }
        if option["projectSelectionRequired"] == true {
            let choices = option["projectChoices"].array ?? []
            if choices.isEmpty {
                stack.addArrangedSubview(promptLabel(String(localized: "Add a matching project on that machine first.")))
            }
            for project in choices {
                guard let id = project["id"].string, let name = project["title"].string else { continue }
                let button = promptButton(String(localized: "Move to \(name)")) { [weak self] in
                    self?.confirmMove(label: label, project: name, environment: environment, id: id)
                }
                button.configuration?.subtitle = project["workspaceRoot"].string
                stack.addArrangedSubview(button)
            }
        } else if option["reason"] == .null {
            stack.addArrangedSubview(promptButton(String(localized: "Move here")) { [weak self] in
                self?.confirmMove(label: label, project: nil, environment: environment, id: option["projectId"].string)
            })
        }
    }

    private func confirmMove(label: String, project: String?, environment: String, id: String?) {
        let destination = project.map { "\(label) · \($0)" } ?? label
        let alert = UIAlertController(title: String(localized: "Move this thread to \(destination)?"),
                                      message: String(localized: "The conversation and code will move. This copy will become read-only."),
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Move"), style: .default) { [weak self] _ in
            self?.send(.move(environment: environment, project: id))
        })
        present(alert, animated: true)
    }
}
