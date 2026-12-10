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
                self?.showStatus(String(localized: "Request copied"))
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
        let machine = item["label"].string.map(LinkedMachineAccess.label) ?? String(localized: "another machine")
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

        guard enabled, moveOptions != nil else {
            stack.addArrangedSubview(promptLabel(String(localized: "This thread cannot move right now.")))
            return
        }
        stack.addArrangedSubview(promptLabel(String(localized: "The destination gets this conversation, unpushed commits, and uncommitted changes. This copy becomes read-only.")))
        if let continuation = item["continuationPrompt"].string, !continuation.isEmpty {
            stack.addArrangedSubview(promptLabel(String(localized: "Instructions after the move"), style: .headline))
            stack.addArrangedSubview(readableText(visibleApprovalText(continuation)))
        }
        if item["type"] == "handoff_request" {
            stack.addArrangedSubview(promptButton(String(localized: "Decline move")) { [weak self] in self?.send(.cancelMove) })
        }
        let destinations = UIStackView()
        destinations.axis = .vertical
        destinations.spacing = 12
        stack.addArrangedSubview(destinations)
        loadDestinations(into: destinations)
    }

    private func loadDestinations(into list: UIStackView, linked: String? = nil) {
        guard let moveOptions else { return }
        list.arrangedSubviews.forEach { $0.removeFromSuperview() }
        let status = promptLabel(String(localized: "Loading linked machines…"), color: .secondaryLabel)
        list.addArrangedSubview(status)
        Task { [weak self, weak list] in
            guard let list else { return }
            do {
                var options = try await moveOptions()
                guard let self, let source = requestWorkspace else { return }
                if let linked {
                    guard let index = options.firstIndex(where: { $0["environmentId"].string == linked }) else {
                        throw EnvironmentAuthError.invalidResponse
                    }
                    let destination = options.remove(at: index)
                    options.insert(destination, at: 0)
                }
                let choices = HandoffLink.choices(on: source, excluding: options)
                if options.isEmpty && choices.isEmpty {
                    status.text = String(localized: "No linked machines")
                    return
                }
                status.removeFromSuperview()
                for option in options { addDestination(option, to: list) }
                guard !choices.isEmpty else { return }
                list.addArrangedSubview(promptLabel(String(localized: "Link a machine"), style: .headline))
                list.addArrangedSubview(promptLabel(String(localized: "Link now. You’ll choose where to move this thread next."),
                                                   style: .footnote, color: .secondaryLabel))
                for choice in choices { addLink(choice, to: list) }
            } catch {
                status.textColor = .systemOrange
                status.text = (error as? HandoffProblem)?.localizedDescription ?? String(localized: "Could not load linked machines.")
                list.addArrangedSubview(promptButton(String(localized: "Retry")) { [weak self, weak list] in
                    if let list { self?.loadDestinations(into: list) }
                })
            }
        }
    }

    private func addLink(_ choice: HandoffLink, to list: UIStackView) {
        let suggested = prompt.item["environmentId"].string == choice.id
        let button = promptButton(suggested ? String(localized: "\(choice.label) (suggested)") : choice.label) {}
        button.configuration?.subtitle = choice.origin.absoluteString
        button.configuration?.image = UIImage(systemName: "link")
        button.configuration?.imagePadding = 8
        let source = LinkedMachineAccess.label(machine)
        button.menu = UIMenu(title: String(localized: "Access for agents on \(source)"), children: choice.levels.map { access in
            UIAction(title: access.title, subtitle: access.detail, attributes: access == .full ? .destructive : []) {
                [weak self, weak list] _ in
                guard let self, let list else { return }
                confirmLink(from: source, to: choice.label, at: choice.origin, access: access) { [weak self, weak list] in
                    if let list { self?.link(choice, access: access, in: list) }
                }
            }
        })
        button.showsMenuAsPrimaryAction = true
        list.addArrangedSubview(button)
    }

    private func link(_ choice: HandoffLink, access: PeerLinkAccess, in list: UIStackView) {
        guard let linkMachine, !submitting else { return }
        setSubmitting(true, message: String(localized: "Connecting…"))
        Task {
            do {
                try await linkMachine(choice, access)
                setSubmitting(false, message: String(localized: "Machine linked"))
                loadDestinations(into: list, linked: choice.id)
            } catch {
                setSubmitting(false, message: (error as? HandoffProblem ?? .link).localizedDescription)
                loadDestinations(into: list)
            }
        }
    }

    private func addDestination(_ option: JSON, to list: UIStackView) {
        guard let environment = option["environmentId"].string, let name = option["label"].string else { return }
        let label = LinkedMachineAccess.label(name)
        let title = prompt.item["environmentId"].string == environment ? String(localized: "\(label) (suggested)") : label
        list.addArrangedSubview(promptLabel(title, style: .headline))
        if let reason = option["reason"].string { list.addArrangedSubview(promptLabel(visibleApprovalText(reason), color: .secondaryLabel)) }
        let target = requestWorkspace?.sessions?.machine(environment)
        let synced = target?.shellReady == true ? target?.projects ?? [] : []
        if option["projectSelectionRequired"] == true {
            var choices = (option["projectChoices"].array ?? []).compactMap(Project.init(wire:))
            let listed = Set(choices.map(\.id))
            choices += synced.filter { !listed.contains($0.id) && $0.raw["archivedAt"] == .null &&
                !$0.isScratch(root: target?.catalog?.scratchWorkspaceRoot) }
            if choices.isEmpty {
                list.addArrangedSubview(promptLabel(String(localized: "Add a matching project on that machine first.")))
            }
            for project in choices {
                let name = LinkedMachineAccess.label(project.title)
                let root = visibleApprovalText(project.workspaceRoot)
                let button = promptButton(String(localized: "Move to \(name)")) { [weak self] in
                    self?.confirmMove(label: label, project: name, environment: environment, id: project.id)
                }
                button.configuration?.subtitle = root
                list.addArrangedSubview(button)
            }
        } else if option["reason"] == .null, let id = option["projectId"].string {
            let project = synced.first { $0.id == id }.map { LinkedMachineAccess.label($0.title) }
            let button = promptButton(project.map { String(localized: "Move to \($0)") } ?? String(localized: "Move here")) {
                [weak self] in self?.confirmMove(label: label, project: project, environment: environment, id: id)
            }
            list.addArrangedSubview(button)
        }
    }

    private func confirmMove(label: String, project: String?, environment: String, id: String) {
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

    func showAdoption() {
        let origin = prompt.item["label"].string.map(LinkedMachineAccess.label) ?? String(localized: "another machine")
        let warning = String(localized: "This agent can only change work started by \(origin). Making this a normal thread lets it work on other threads and use this machine’s links. This cannot be undone.")
        stack.addArrangedSubview(promptLabel(warning))
        guard enabled else {
            stack.addArrangedSubview(promptLabel(String(localized: "This connection cannot answer the request.")))
            return
        }
        let action = String(localized: "Make normal")
        stack.addArrangedSubview(promptButton(action) { [weak self] in
            let alert = UIAlertController(title: String(localized: "Make this a normal thread?"),
                                          message: warning, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: action, style: .destructive) { [weak self] _ in self?.send(.adopt) })
            self?.present(alert, animated: true)
        })
    }
}
