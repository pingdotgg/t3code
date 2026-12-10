import UIKit

extension WorkspaceController {
    var openWorkspaces: [WorkspaceController] {
        var result = [self]
        while let current = result.last, let next = current.presentedViewController as? WorkspaceController {
            result.append(next)
        }
        return result
    }

    var visibleWorkspace: WorkspaceController {
        (presentedViewController as? WorkspaceController)?.visibleWorkspace ?? self
    }

    // A visit borrows the live workspace. Its chat, permissions, tools and drafts
    // stay on the owning machine even when the two hosts use identical IDs.
    func visit(_ target: SavedEnvironment, route: WorkspaceRoute,
               make: @escaping (SavedEnvironment) -> WorkspaceController) {
        var ancestor = parentMachine
        while let previous = ancestor {
            if previous.environment.id == target.id {
                previous.endVisit { previous.follow(route) }
                return
            }
            ancestor = previous.parentMachine
        }
        guard presentedViewController == nil else { reportFailure(WorkspaceError.unavailable); return }
        let next = make(target)
        guard next.parent == nil, next.parentMachine == nil else { reportFailure(WorkspaceError.unavailable); return }
        next.setInbox(nil)
        next.parentMachine = self
        next.skipRestoration()
        next.modalPresentationStyle = .fullScreen
        present(next, animated: UIView.areAnimationsEnabled) { [weak next] in next?.follow(route) }
    }

    func visitCloseButton() -> UIBarButtonItem? {
        guard let parentMachine else { return nil }
        let item = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeVisit))
        item.accessibilityLabel = String(localized: "Return to \(parentMachine.environment.name)")
        item.accessibilityIdentifier = "workspace.return"
        return item
    }

    @objc func closeVisit() {
        parentMachine?.endVisit()
    }

    func finishVisit() {
        cancelOpening()
        parentMachine = nil
        if sessions == nil { stop() }
    }

    private func endVisit(completion: (() -> Void)? = nil) {
        guard let next = presentedViewController as? WorkspaceController else { return }
        guard !next.isBeingDismissed else { return }
        let visits = next.openWorkspaces
        for controller in visits { controller.saveReadingPosition() }
        dismiss(animated: UIView.areAnimationsEnabled) {
            for controller in visits.reversed() { controller.finishVisit() }
            completion?()
        }
    }
}
