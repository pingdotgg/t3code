import UIKit

struct WorkspaceGeometry: Equatable {
    var sidebar: CGFloat
    var inspector: CGFloat
    var overlay: Bool
    var pinsSidebar: Bool
    var supportsInspectorColumn: Bool
    var roomForThree: Bool

    init(size: CGSize, insets: UIEdgeInsets, hinge: Bool, division: CGRect?, rightToLeft: Bool = false) {
        let width = max(0, size.width - insets.left - insets.right)
        // The chat changes sides when an inspector replaces the sidebar.
        var leading = width, trailing = width
        var seam: CGFloat?
        if let fold = division, fold.height > fold.width, fold.intersects(CGRect(origin: .zero, size: size)) {
            let left = fold.minX - insets.left
            let right = size.width - fold.maxX - insets.right
            (leading, trailing) = rightToLeft ? (right, left) : (left, right)
            // Split widths exclude the system bar. Fold coordinates include it.
            seam = rightToLeft ? size.width - insets.right - fold.midX : fold.midX - insets.left
        }
        let wide = size.width >= 820
        supportsInspectorColumn = wide && width >= 600 && leading >= 320 && trailing >= 260
        // The landscape cover can fit a tiled sidebar by width alone. Restoring
        // it on close would put the list over the active editor.
        overlay = width < 600 || leading < 280 || trailing < 320 || (hinge && (!wide || size.width < size.height))
        pinsSidebar = seam != nil && !overlay
        sidebar = overlay ? min(350, width) : seam ?? min(380, max(320, (width * 0.38).rounded()))
        let share = hinge ? 0.50 : 0.40
        inspector = max(260, min(width - 320, seam.map { width - $0 } ?? (width * share).rounded()))
        roomForThree = width - sidebar - inspector >= 320
    }

    // UIKit reports a fold in each column's coordinates. A column can overlap
    // just the edge of the fold, or span both halves when its neighbor is hidden.
    static func columnInsets(bounds: CGRect, safe: UIEdgeInsets, divisions: [CGRect]) -> UIEdgeInsets {
        var left = bounds.minX + safe.left
        var right = bounds.maxX - safe.right
        for region in divisions where region.height > region.width {
            let fold = bounds.intersection(region)
            guard !fold.isEmpty, fold.maxX > left, fold.minX < right else { continue }
            if right - fold.maxX >= fold.minX - left { left = fold.maxX }
            else { right = fold.minX }
        }
        return UIEdgeInsets(top: 0, left: left - bounds.minX - safe.left, bottom: 0, right: bounds.maxX - right - safe.right)
    }

    // Keep scrolling continuous in laptop pose. Only lift fixed controls if
    // their resting position above the keyboard would put them across the fold.
    static func composerInsets(bounds: CGRect, safe: UIEdgeInsets, divisions: [CGRect], occlusions: [CGRect],
                               controlsHeight: CGFloat, keyboardTop: CGFloat? = nil) -> UIEdgeInsets {
        guard controlsHeight > 0 else { return .zero }
        var left = bounds.minX + safe.left
        var right = bounds.maxX - safe.right
        var bottom = bounds.maxY - safe.bottom
        func coversControls(_ region: CGRect) -> Bool {
            let edge = min(bottom, keyboardTop ?? bottom)
            return region.minY < edge && region.maxY > max(bounds.minY + safe.top, edge - controlsHeight)
                && region.maxX > left && region.minX < right
        }
        for fold in divisions where fold.width > fold.height && coversControls(fold) {
            bottom = max(bounds.minY, fold.minY)
        }
        for region in occlusions where coversControls(region) {
            let spaceBefore = region.minX - left
            let spaceAfter = right - region.maxX
            if max(spaceBefore, spaceAfter) < 280 { bottom = max(bounds.minY, region.minY) }
            else if spaceAfter >= spaceBefore { left = region.maxX }
            else { right = region.minX }
        }
        return UIEdgeInsets(top: 0, left: left - bounds.minX - safe.left,
                            bottom: bounds.maxY - bottom - safe.bottom, right: bounds.maxX - right - safe.right)
    }
}

// Settle the scroll on edge touch-down and leave Back recognition to UIKit.
private final class BackSwipeObserver: UITapGestureRecognizer, UIGestureRecognizerDelegate {
    private weak var navigation: UINavigationController?

    init(_ navigation: UINavigationController) {
        self.navigation = navigation
        super.init(target: nil, action: nil)
        delegate = self
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard let view else { return false }
        let x = touch.location(in: view).x
        let leading = view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? view.bounds.maxX - x : x - view.bounds.minX
        guard leading <= 36, let navigation, let page = navigation.topViewController,
              navigation.viewControllers.first !== page || (page as? ChatController)?.workspace?.isCollapsed == true ||
                (navigation.parent as? ToolPane)?.showsThread == true,
              let content = page.viewIfLoaded, let target = touch.view, target.isDescendant(of: content)
        else { return false }
        var ancestor: UIView? = target
        while let item = ancestor {
            if let scroll = item as? UIScrollView, scroll.isScrollEnabled {
                // During spring-back UIKit can clear isDecelerating before the
                // offset is in bounds. The pan still takes the next drag then.
                let inset = scroll.adjustedContentInset
                let bottom = max(-inset.top, scroll.contentSize.height - scroll.bounds.height + inset.bottom)
                let right = max(-inset.left, scroll.contentSize.width - scroll.bounds.width + inset.right)
                let offset = scroll.contentOffset
                if scroll.isDecelerating || offset.y < -inset.top || offset.y > bottom ||
                    offset.x < -inset.left || offset.x > right {
                    scroll.stopScrollingAndZooming()
                }
            }
            if item === content { break }
            ancestor = item.superview
        }
        return false
    }
}

class HorizontalNavigation: UINavigationController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.addGestureRecognizer(BackSwipeObserver(self))
    }

    #if canImport(UIKit, _version: 9127.0.85)
    // Keep the same controls on both displays.
    @available(iOS 27.1, *)
    override var preferredVerticalBarBehavior: UIVerticalBarBehavior { .disabled }
    @available(iOS 27.1, *)
    override var childForPreferredVerticalBarBehavior: UIViewController? { nil }
    #endif
}

class WorkspaceColumn: HorizontalNavigation {
    #if canImport(UIKit, _version: 9127.0.85)
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard #available(iOS 27.1, *), view.window != nil else { return }
        var safe = view.safeAreaInsets
        safe.left = max(0, safe.left - additionalSafeAreaInsets.left)
        safe.right = max(0, safe.right - additionalSafeAreaInsets.right)
        let folds = topViewController is ChatColumns ? [] : view.reservedRegions(kind: .division).map(\.frame)
        var extra = WorkspaceGeometry.columnInsets(bounds: view.bounds, safe: safe, divisions: folds)
        // UIKit rounds safe areas to pixels. Apply that rounding before comparing
        // the next inset so fractional fold coordinates settle in one pass.
        let scale = max(1, traitCollection.displayScale)
        extra.left = ceil(extra.left * scale) / scale
        extra.right = ceil(extra.right * scale) / scale
        if extra != additionalSafeAreaInsets { additionalSafeAreaInsets = extra }
    }
    #endif
}
