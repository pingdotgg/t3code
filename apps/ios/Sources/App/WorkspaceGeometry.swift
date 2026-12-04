import UIKit

struct WorkspaceGeometry: Equatable {
    var sidebar: CGFloat
    var inspector: CGFloat
    var overlay: Bool
    var supportsInspectorColumn: Bool
    var roomForThree: Bool

    init(size: CGSize, insets: UIEdgeInsets, hinge: Bool, division: CGRect?, rightToLeft: Bool = false) {
        let width = max(0, size.width - insets.left - insets.right)
        let seam = division.flatMap { rect -> CGFloat? in
            let left = rect.minX - insets.left
            let right = size.width - insets.right - rect.maxX
            guard rect.height >= size.height / 2, (rightToLeft ? right : left) >= 280,
                  (rightToLeft ? left : right) >= 320 else { return nil }
            return rightToLeft ? size.width - rect.midX : rect.midX
        }
        overlay = seam == nil && (width < 600 || (hinge && size.width < size.height))
        sidebar = seam ?? (overlay ? min(350, width) : min(380, max(280, (width * 0.32).rounded())))
        supportsInspectorColumn = size.width >= 820 && width >= 600
        inspector = max(260, min(size.width - 320, seam.map { size.width - $0 } ?? (width * 0.40).rounded()))
        roomForThree = width - sidebar - inspector >= 320
    }

    // UIKit reports a fold in each column's coordinates. A column can overlap
    // just the edge of the fold, or span both halves when its neighbor is hidden.
    static func clearance(bounds: CGRect, safe: UIEdgeInsets, divisions: [CGRect], occlusions: [CGRect] = []) -> UIEdgeInsets {
        var left = bounds.minX + safe.left
        var right = bounds.maxX - safe.right
        var bottom = bounds.maxY - safe.bottom
        for region in divisions where region.height >= bounds.height / 2 {
            let fold = bounds.intersection(region)
            guard !fold.isEmpty, fold.maxX > left, fold.minX < right else { continue }
            if right - fold.maxX >= fold.minX - left { left = fold.maxX }
            else { right = fold.minX }
        }
        for region in occlusions where region.maxY >= bottom && region.minY < bottom && region.maxX > left && region.minX < right {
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

class WorkspaceColumn: UINavigationController {
    #if canImport(UIKit, _version: 9127.0.85)
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard #available(iOS 27.1, *), view.window != nil else { return }
        var safe = view.safeAreaInsets
        safe.left -= additionalSafeAreaInsets.left
        safe.right -= additionalSafeAreaInsets.right
        let folds = view.reservedRegions(kind: .division).filter(\.isActive).map(\.frame)
        let extra = WorkspaceGeometry.clearance(bounds: view.bounds, safe: safe, divisions: folds)
        if extra != additionalSafeAreaInsets { additionalSafeAreaInsets = extra }
    }
    #endif
}
