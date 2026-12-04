import UIKit

extension WorkspaceController {
    var openWorkspaces: [WorkspaceController] {
        var result = [self]
        while let next = result.last?.presentedViewController as? WorkspaceController {
            result.append(next)
        }
        return result
    }

    var visibleWorkspace: WorkspaceController { openWorkspaces.last ?? self }

    // A link borrows the other machine. Keep the original split, draft and scroll
    // position alive, and unwind a link back to a machine already on screen.
    func visit(_ target: SavedEnvironment, route: WorkspaceRoute,
               make: @escaping (SavedEnvironment) -> WorkspaceController) {
        if let sideChat, presentedViewController === sideChat.navigationController {
            moveToMain(sideChat) { self.visit(target, route: route, make: make) }
            return
        }
        var ancestor = parentMachine
        while let previous = ancestor {
            if previous.environment.id == target.id {
                previous.endVisit { previous.follow(route) }
                return
            }
            ancestor = previous.parentMachine
        }
        guard presentedViewController == nil else { return }
        let next = make(target)
        next.parentMachine = self
        next.skipRestoration()
        next.modalPresentationStyle = .pageSheet
        next.sheetPresentationController?.prefersGrabberVisible = true
        next.sheetPresentationController?.prefersPageSizing = false
        next.presentationController?.delegate = self
        present(next, animated: UIView.areAnimationsEnabled) { [weak next] in next?.follow(route) }
    }

    func visitCloseButton() -> UIBarButtonItem? {
        guard let parentMachine else { return nil }
        let item = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeVisit))
        item.accessibilityLabel = String(localized: "Return to \(parentMachine.environment.name)")
        item.accessibilityIdentifier = "workspace.return"
        return item
    }

    @objc func closeVisit() { parentMachine?.endVisit() }

    func finishVisit() {
        parentMachine = nil
        if sessions == nil { stop() }
    }

    private func endVisit(completion: (() -> Void)? = nil) {
        guard let next = presentedViewController as? WorkspaceController, !next.isBeingDismissed else { return }
        let visits = next.openWorkspaces
        for controller in visits { controller.saveReadingPosition() }
        dismiss(animated: UIView.areAnimationsEnabled) {
            for controller in visits.reversed() { controller.finishVisit() }
            completion?()
        }
    }
}
