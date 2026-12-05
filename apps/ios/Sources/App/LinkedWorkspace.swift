import UIKit

extension WorkspaceController {
    var openWorkspaces: [WorkspaceController] {
        var result = [self]
        while let current = result.last, let next = current.presentedViewController as? WorkspaceController ?? current.besideMachine {
            result.append(next)
        }
        return result
    }

    var visibleWorkspace: WorkspaceController {
        if let modal = presentedViewController as? WorkspaceController { return modal.visibleWorkspace }
        if let nav = presentedViewController as? UINavigationController, ownsInspector(nav), let besideMachine {
            return besideMachine.visibleWorkspace
        }
        return self
    }

    // A visit borrows the live workspace. Its chat, permissions, tools and drafts
    // stay on the owning machine even when the two hosts use identical IDs.
    func visit(_ target: SavedEnvironment, route: WorkspaceRoute,
               make: @escaping (SavedEnvironment) -> WorkspaceController) {
        if let next = besideMachine, next.environment.id == target.id {
            showFoldedChat()
            next.followInPane(route)
            return
        }
        if let sideChat, presentedViewController === sideChat.navigationController {
            moveToMain(sideChat) { self.visit(target, route: route, make: make) }
            return
        }
        if let presented = presentedViewController as? UINavigationController, ownsInspector(presented) {
            closeInspector { self.visit(target, route: route, make: make) }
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
        guard presentedViewController == nil else { reportFailure(WorkspaceError.unavailable); return }
        let next = make(target)
        guard next.parent == nil, next.parentMachine == nil else { reportFailure(WorkspaceError.unavailable); return }
        next.parentMachine = self
        next.skipRestoration()
        if canShowBesideChat, chat != nil {
            presentInspector(machineColumn(next))
            next.followInPane(route)
        } else {
            next.modalPresentationStyle = .pageSheet
            next.sheetPresentationController?.prefersGrabberVisible = true
            next.sheetPresentationController?.prefersPageSizing = false
            next.presentationController?.delegate = self
            present(next, animated: UIView.areAnimationsEnabled) { [weak next] in next?.follow(route) }
        }
    }

    func machineColumn(_ machine: WorkspaceController) -> WorkspaceColumn {
        machine.closeInspector()
        let nav = WorkspaceColumn(rootViewController: MachinePane(machine: machine))
        nav.setNavigationBarHidden(true, animated: false)
        return nav
    }

    private func followInPane(_ route: WorkspaceRoute) {
        // The pane itself provides the return path to the source conversation.
        if case .thread(var destination) = route {
            destination.linked = false
            openThread(destination)
        } else { follow(route) }
    }

    func visitCloseButton() -> UIBarButtonItem? {
        guard let parentMachine else { return nil }
        let item = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeVisit))
        item.accessibilityLabel = String(localized: "Return to \(parentMachine.environment.name)")
        item.accessibilityIdentifier = "workspace.return"
        return item
    }

    @objc func closeVisit() {
        if let parentMachine, parentMachine.besideMachine === self { parentMachine.returnFromSecondChat() }
        else { parentMachine?.endVisit() }
    }

    func finishVisit() {
        cancelOpening()
        parentMachine = nil
        if sessions == nil { stop() }
    }

    private func endVisit(completion: (() -> Void)? = nil) {
        if besideMachine != nil { closeInspector(completion: completion); return }
        guard let next = presentedViewController as? WorkspaceController, !next.isBeingDismissed else { return }
        let visits = next.openWorkspaces
        for controller in visits { controller.saveReadingPosition() }
        dismiss(animated: UIView.areAnimationsEnabled) {
            for controller in visits.reversed() { controller.finishVisit() }
            completion?()
        }
    }

    func canOpenBeside(_ id: String, on machine: WorkspaceController) -> Bool {
        canShowBesideChat && chat != nil && (machine !== self || id != chat?.threadID)
    }

    func besideAction(for machine: WorkspaceController, thread: ThreadSummary,
                      search: (query: String, messageID: String?)? = nil) -> UIAction? {
        guard canOpenBeside(thread.id, on: machine) else { return nil }
        return UIAction(title: String(localized: "Open beside"), image: UIImage(systemName: "rectangle.split.2x1")) { [weak self, weak machine] _ in
            guard let self, let machine, machine === self || sessions?.machine(machine.environment.id) === machine else { return }
            openBeside(.init(id: thread.id, search: search), on: machine)
        }
    }

    func openBeside(_ destination: ThreadDestination, on machine: WorkspaceController) {
        var target = destination
        target.linked = true
        if machine === self { openThread(target) }
        else { onSwitch?(machine.environment, .thread(target)) }
    }
}

// Keep the second machine's own navigation stack intact when UIKit moves
// the inspector between a column and a sheet.
final class MachinePane: UIViewController {
    let machine: WorkspaceController

    init(machine: WorkspaceController) {
        self.machine = machine
        super.init(nibName: nil, bundle: nil)
        addChild(machine)
        machine.traitOverrides.horizontalSizeClass = .regular
        machine.displayModeButtonVisibility = .never
        machine.presentsWithGesture = false
        machine.preferredDisplayMode = .secondaryOnly
        machine.view.frame = view.bounds
        machine.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(machine.view)
        machine.didMove(toParent: self)
        machine.show(.secondary)
    }

    required init?(coder: NSCoder) { fatalError() }

    func detach() {
        guard machine.parent === self else { return }
        machine.saveReadingPosition()
        machine.willMove(toParent: nil)
        machine.view.removeFromSuperview()
        machine.removeFromParent()
        machine.traitOverrides.remove(UITraitHorizontalSizeClass.self)
        machine.displayModeButtonVisibility = .automatic
        machine.presentsWithGesture = true
        machine.restoreAfterVisit()
        machine.finishVisit()
    }
}
