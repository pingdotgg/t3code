import UIKit

// Keep the active navigation stack in the window through a fold. Moving a
// focused input between a sheet and an inspector leaves a keyboard host behind
// on every display change on iOS 27.2.
final class ChatColumns: UIViewController {
    let main = WorkspaceColumn()
    let second: WorkspaceColumn
    private let secondPane: UIViewController
    private var width: CGFloat?
    private var active: WorkspacePair.Pane = .main

    init(second: WorkspaceColumn) {
        self.second = second
        if let tools = second as? ThreadTools {
            secondPane = ToolPane(tools: tools)
        } else {
            secondPane = second
        }
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    func display(trailingWidth: CGFloat?, active: WorkspacePair.Pane) {
        self.width = trailingWidth
        self.active = active
        let panes: [(UIViewController, WorkspacePair.Pane)] = [(main, .main), (secondPane, .second)]
        for (column, pane) in panes {
            if width != nil || active == pane {
                guard column.parent == nil else { continue }
                addChild(column)
                layoutColumns()
                view.addSubview(column.view)
                column.didMove(toParent: self)
            } else { remove(column) }
        }
        layoutColumns()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutColumns()
    }

    private func layoutColumns() {
        let bounds = view.bounds
        let rtl = view.effectiveUserInterfaceLayoutDirection == .rightToLeft
        #if canImport(UIKit, _version: 9127.0.85)
        // The workspace can switch to one column while this view still spans
        // the inner display. Stretching a nested split over the hinge at that
        // point can hang UIKit while it computes the new safe area.
        if #available(iOS 27.1, *), let fold = view.reservedRegions(kind: .division).map(\.frame).first(where: {
            $0.height > $0.width && $0.minX > bounds.minX && $0.maxX < bounds.maxX
        }) {
            let left = bounds.divided(atDistance: fold.minX - bounds.minX, from: .minXEdge).slice
            let right = bounds.divided(atDistance: bounds.maxX - fold.maxX, from: .maxXEdge).slice
            if main.parent === self { main.view.frame = rtl ? right : left }
            if secondPane.parent === self { secondPane.view.frame = rtl ? left : right }
            return
        }
        #endif
        guard let width else {
            (active == .main ? main : secondPane).view.frame = bounds
            return
        }
        let edge = rtl ? view.safeAreaInsets.left : view.safeAreaInsets.right
        let split = bounds.divided(atDistance: min(bounds.width, width + edge), from: rtl ? .minXEdge : .maxXEdge)
        main.view.frame = split.remainder
        secondPane.view.frame = split.slice
    }

    private func remove(_ column: UIViewController) {
        guard column.parent === self else { return }
        // The container stays visible, so UIKit can skip the departing chat's
        // disappearance callback when its machine is detached in the same pass.
        let visible = column.viewIfLoaded?.window != nil
        if visible { column.beginAppearanceTransition(false, animated: false) }
        column.willMove(toParent: nil)
        column.view.removeFromSuperview()
        // ToolPane detaches its navigation stack in didMove. Finish forwarding
        // disappearance while that stack is still a child.
        if visible { column.endAppearanceTransition() }
        column.removeFromParent()
    }

    func detach() {
        remove(main)
        remove(secondPane)
    }
}
