import UIKit

extension UIFont {
    // A navigation bar has two fixed rows even at accessibility text sizes.
    static var navigationCaption: UIFont {
        .systemFont(ofSize: min(15, preferredFont(forTextStyle: .footnote).pointSize))
    }
}

extension UINavigationItem {
    func setTitle(_ name: String, machine: String, count: String? = nil) {
        let owner = count.map { machine + " · " + $0 } ?? machine
        if #available(iOS 26, *) {
            title = name
            setMachineSubtitle(machine, in: owner)
        } else {
            title = owner + " · " + name
        }
    }

    func setCheckoutSubtitle(_ text: String) {
        if #available(iOS 26, *) {
            var value = AttributedString(text)
            value.foregroundColor = UIColor.label
            attributedSubtitle = value
        } else { prompt = text }
    }

    @available(iOS 26, *)
    func setMachineSubtitle(_ machine: String?, in text: String) {
        guard let machine else {
            attributedSubtitle = nil
            subtitle = text
            return
        }
        var value = AttributedString(text)
        value.emphasizeMachine(machine)
        attributedSubtitle = value
    }
}

extension AttributedString {
    // A general conversion looks up every loaded attribute scope at launch.
    // Button titles use only these three UIKit attributes.
    private struct ButtonAttributes: AttributeScope {
        let attachment: AttributeScopes.UIKitAttributes.AttachmentAttribute
        let font: AttributeScopes.UIKitAttributes.FontAttribute
        let foregroundColor: AttributeScopes.UIKitAttributes.ForegroundColorAttribute
    }

    init(buttonTitle value: NSAttributedString) {
        self = (try? AttributedString(value, including: ButtonAttributes.self)) ?? AttributedString(value)
    }

    @MainActor mutating func emphasizeMachine(_ machine: String, condensed: Bool = false) {
        guard let range = range(of: machine) else { return }
        let size = UIFont.navigationCaption.pointSize
        if condensed { self.font = UIFont.systemFont(ofSize: size, weight: .regular, width: .condensed) }
        self[range].foregroundColor = UIColor.label
        self[range].font = UIFont.systemFont(ofSize: size, weight: .bold, width: condensed ? .condensed : .standard)
    }
}

final class NavigationSearchField: UISearchTextField {
    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.layoutFittingExpandedSize.width, height: 44)
    }

    init() {
        super.init(frame: .zero)
        autocapitalizationType = .none
        autocorrectionType = .no
        clearButtonMode = .whileEditing
        returnKeyType = .search
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError() }

    func header(close: @escaping () -> Void) -> UIView {
        // Duo can move a system Close item to the side of the first search result.
        let button = UIButton(type: .close)
        button.accessibilityLabel = String(localized: "Close")
        button.addAction(UIAction { _ in close() }, for: .touchUpInside)
        button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        let stack = UIStackView(arrangedSubviews: [button, self])
        stack.spacing = 8
        accessibilityLabel = placeholder
        return stack
    }
}
