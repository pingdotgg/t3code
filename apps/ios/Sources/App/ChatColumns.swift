import UIKit

// Keep the active navigation stack in the window through a fold. Moving a
// focused input between a sheet and an inspector leaves a keyboard host behind
// on every display change on iOS 27.2.
final class ChatColumns: UIViewController, UIGestureRecognizerDelegate {
    let main = WorkspaceColumn()
    let inspector: WorkspaceColumn
    private let pane: UIViewController
    private var width: CGFloat?
    private var prefersChat = false
    private(set) var isPreviewingChat = false
    var isSideBySide: Bool { width != nil }
    var hiddenTool: WorkspaceAction? {
        guard width == nil, pane.parent == nil, main.parent === self, main.viewIfLoaded?.isHidden == false else { return nil }
        return (inspector as? ThreadTools)?.selected
    }

    init(inspector: WorkspaceColumn) {
        self.inspector = inspector
        if let tools = inspector as? ThreadTools {
            pane = ToolPane(tools: tools)
        } else {
            pane = inspector
        }
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        // Both child controllers have flexible widths. Autoresizing would
        // collapse the hidden chat to zero before layoutColumns sees the cover.
        view.autoresizesSubviews = false
        guard inspector is ThreadTools else { return }
        let touches = UITapGestureRecognizer()
        touches.delegate = self
        view.addGestureRecognizer(touches)
        for name in [UITextField.textDidChangeNotification, UITextView.textDidChangeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(typed(_:)), name: name, object: nil)
        }
    }

    // UIKit can restore or dismiss focus during a fold. Remember the last touch
    // or edit instead. Decline the touch so it always goes to the original control.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        rememberPane(touch.view)
        return false
    }

    @objc private func typed(_ note: Notification) {
        rememberPane(note.object as? UIView)
    }

    private func rememberPane(_ input: UIView?) {
        guard width != nil, let input else { return }
        if input.isDescendant(of: main.view) { prefersChat = true }
        else if input.isDescendant(of: pane.view) { prefersChat = false }
    }

    func showTool() {
        prefersChat = false
        display(trailingWidth: width)
    }

    func showChat() {
        if let workspace = splitViewController as? WorkspaceController, workspace.isCollapsed {
            workspace.parkTool()
            return
        }
        prefersChat = true
        display(trailingWidth: width)
    }

    func display(trailingWidth: CGFloat?, previewChat: Bool = false) {
        // Scrolling the other pane for reference doesn't move the insertion point.
        if width != nil, trailingWidth == nil {
            if (inspector.topViewController as? SourceFileViewController)?.isTyping == true {
                prefersChat = false
            } else if (main.topViewController as? ChatController)?.composer.hasFocus == true {
                prefersChat = true
            }
        }
        width = trailingWidth
        let wasPreviewing = isPreviewingChat
        isPreviewingChat = previewChat
        let chatOnly = width == nil && prefersChat && inspector.presentedViewController == nil
        let covered = width == nil && !chatOnly && !previewChat
        let wasHidden = main.viewIfLoaded?.isHidden == true
        if !covered { attach(main) }
        if covered && (splitViewController as? WorkspaceController)?.hasHinge != true {
            remove(main)
        } else if main.parent === self, main.view.isHidden != covered {
            // Keep the chat's navigation bar and live subscription through a fold.
            if covered {
                (main.topViewController as? ChatController)?.timeline.detachReadingAloud()
                main.view.endEditing(true)
            }
            main.view.isHidden = covered
        }
        if chatOnly { remove(pane) } else { attach(pane) }
        if previewChat != wasPreviewing {
            main.view.isUserInteractionEnabled = !previewChat
            main.view.accessibilityElementsHidden = previewChat
            if previewChat { view.bringSubviewToFront(pane.view) }
        }
        if !covered, wasHidden || wasPreviewing {
            (main.topViewController as? ChatController)?.toolUncoveredChat()
        }
        (pane as? ToolPane)?.showsThread = width == nil
        main.topViewController?.viewIfLoaded?.setNeedsLayout()
        layoutColumns()
    }

    private func attach(_ column: UIViewController) {
        guard column.parent == nil else { return }
        addChild(column)
        layoutColumns()
        view.addSubview(column.view)
        column.didMove(toParent: self)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutColumns()
    }

    private func layoutColumns() {
        let bounds = view.bounds
        // The split view adopts the new display before these bounds change.
        // Don't rewrap a file at the old screen width or shrink chat to zero.
        if let workspace = splitViewController as? WorkspaceController, workspace.hasHinge,
           bounds.width > workspace.view.bounds.width || (width ?? 0) >= bounds.width { return }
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
            if pane.parent === self { pane.view.frame = rtl ? left : right }
            return
        }
        #endif
        guard let width else {
            if main.parent === self, !main.view.isHidden { main.view.frame = bounds }
            if pane.parent === self, pane.view.transform.isIdentity { pane.view.frame = bounds }
            return
        }
        let edge = rtl ? view.safeAreaInsets.left : view.safeAreaInsets.right
        let split = bounds.divided(atDistance: min(bounds.width, width + edge), from: rtl ? .minXEdge : .maxXEdge)
        main.view.frame = split.remainder
        pane.view.frame = split.slice
    }

    private func remove(_ column: UIViewController) {
        guard column.parent === self else { return }
        // The container stays visible, so forward disappearance to the departing column.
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
        remove(pane)
    }
}
