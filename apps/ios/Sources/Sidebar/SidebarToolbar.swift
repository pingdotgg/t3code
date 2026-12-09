import UIKit

@MainActor enum SidebarToolbar {
    // System spacing between individual bar items crowds narrow sidebar columns.
    static func items(_ actions: [UIMenuElement]) -> [UIBarButtonItem] {
        guard !actions.isEmpty else { return [] }
        let buttons = actions.map { action in
            let button = UIButton(type: .system)
            button.setImage(action.image, for: .normal)
            button.setPreferredSymbolConfiguration(.init(pointSize: 20), forImageIn: .normal)
            button.tintColor = .label
            button.accessibilityLabel = action.title
            button.largeContentTitle = action.title
            button.showsLargeContentViewer = true
            if let menu = action as? UIMenu {
                button.menu = menu
                button.showsMenuAsPrimaryAction = true
            } else if let action = action as? UIAction {
                button.addAction(action, for: .touchUpInside)
            }
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            return button
        }
        return [UIBarButtonItem(customView: buttons.count == 1 ? buttons[0] : UIStackView(arrangedSubviews: buttons)), .flexibleSpace()]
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
