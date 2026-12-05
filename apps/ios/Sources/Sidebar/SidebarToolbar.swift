import UIKit

@MainActor enum SidebarToolbar {
    static func items(leading: [UIAction], trailing: [UIAction], traits: UITraitCollection) -> [UIBarButtonItem] {
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *), traits.verticalBarEdge != .unspecified {
            // Keep separate items so UIKit can rotate the bar and move actions into overflow.
            return leading.map { UIBarButtonItem(primaryAction: $0) } + [.flexibleSpace()]
                + trailing.map { UIBarButtonItem(primaryAction: $0) }
        }
        #endif
        return group(leading) + [.flexibleSpace()] + group(trailing)
    }

    // System spacing between individual bar items crowds narrow sidebar columns.
    private static func group(_ actions: [UIAction]) -> [UIBarButtonItem] {
        guard !actions.isEmpty else { return [] }
        let buttons = actions.map { action in
            let button = UIButton(type: .system)
            button.setImage(action.image, for: .normal)
            button.setPreferredSymbolConfiguration(.init(pointSize: 20), forImageIn: .normal)
            button.tintColor = .label
            button.accessibilityLabel = action.title
            button.largeContentTitle = action.title
            button.showsLargeContentViewer = true
            button.addAction(action, for: .touchUpInside)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            return button
        }
        return [UIBarButtonItem(customView: buttons.count == 1 ? buttons[0] : UIStackView(arrangedSubviews: buttons))]
    }
}

extension UITableView {
    func prepareForFloatingToolbar() {
        guard #available(iOS 26, *) else { return }
        bottomEdgeEffect.style = .hard
        // The floating buttons can extend above the inset that UIKit adds for the bar.
        contentInset.bottom = max(contentInset.bottom, 20)
    }
}
