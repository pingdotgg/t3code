import UIKit

extension WorkspaceController {
    func leaveReview(_ completion: @escaping () -> Void) {
        // Reviews also open from a workflow in Settings, outside the inspector.
        if presentedViewController != nil { dismiss(animated: true, completion: completion) }
        else { closeInspector(completion: completion) }
    }

    func openReviewDraft(project: Project, prompt: String, checkout: JSON?, origin: ReviewItem?) {
        guard canWrite, connected, !showingCache else { reportFailure(WorkspaceError.readOnly); return }
        if chat?.project.id != project.id || chat?.threadID != nil || chat?.newDraftKey != nil {
            newThread(project, linked: chat?.threadID != nil)
        }
        guard let chat else { return }
        chat.loadViewIfNeeded()
        let stage = { [weak self, weak chat] in
            guard let chat, self?.chat === chat, chat.threadID == nil else { return }
            chat.stageReviewPrompt(prompt, checkout: checkout, origin: origin)
        }
        if let transition = chat.transitionCoordinator, transition.animate(alongsideTransition: nil, completion: { _ in stage() }) { return }
        stage()
    }
}

extension ChatController {
    func appendReviewContext(_ text: String) throws {
        guard composer.pendingSend == nil else { throw ReviewTriage.Failure.pendingSend }
        try composer.validateRestore([])
        try composer.appendContext(text)
    }

    fileprivate func stageReviewPrompt(_ prompt: String, checkout: JSON?, origin: ReviewItem?) {
        guard composer.pendingSend == nil else { reportFailure(ReviewTriage.Failure.pendingSend); return }
        func setDestination() {
            if let checkout { selectedWorkspace = checkout }
            reviewOrigin = origin
            composer.reviewOrigin = origin
        }
        do {
            try composer.prefill(prompt)
            if checkout == nil, selectedWorkspace?["type"] == "pull_request" { selectedWorkspace = nil }
            setDestination()
        } catch {
            let title = String(localized: "Append to the existing draft?")
            let message = checkout.map { String(localized: "This draft will use \(NewWorkspacePicker.title(for: $0)).") }
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Append"), style: .default) { [self] _ in
                guard threadID == nil, composer.pendingSend == nil else { return }
                do {
                    try appendReviewContext(prompt)
                    setDestination()
                } catch { reportFailure(error) }
            })
            present(alert, animated: true)
        }
    }

    func reviewActions() -> [UIMenuElement] {
        guard environment.permissions.contains("orchestration:read"), let workspace else { return [] }
        var items = [reviewOrigin].compactMap { $0 }
        if let thread {
            let raw = workspace.snapshot.threads.first { $0.id == thread.id }?.raw ?? thread.raw
            items += ReviewItem.linked(in: raw, projectID: project.id).filter { !$0.matches(reviewOrigin) }
        }
        guard !items.isEmpty else { return [] }
        return [UIMenu(options: .displayInline, children: items.map { item in
            let symbol = item.kind == .issue ? "circle.inset.filled" : "arrow.triangle.pull"
            return UIAction(title: "\(item.key) · \(item.title)", image: UIImage(systemName: symbol)) { [weak self, weak workspace] _ in
                guard let self, let workspace else { return }
                workspace.moveToMain(self) {
                    let page = ReviewDetailViewController(rpc: workspace.rpc, environment: workspace.environment, item: item)
                    workspace.showInspector(page)
                }
            }
        })]
    }

    func linkReviewAfterSend(_ text: String) {
        guard canWrite, let threadID, let item = reviewOrigin else { return }
        guard let command = item.linkAfterSend(threadID: threadID, text: text) else {
            reviewOrigin = nil
            return
        }
        guard item.kind == .pullRequest || workspace?.catalog?.supportsIssueLinkedThreads == true else { return }
        // A failed link must never retry a message that was already sent.
        performAction { [rpc] in _ = try await rpc.call("orchestration.dispatchCommand", command) }
    }
}
