import UIKit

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

    @available(iOS 26, *)
    func setMachineSubtitle(_ machine: String?, in text: String) {
        guard let machine else {
            attributedSubtitle = nil
            subtitle = text
            return
        }
        var value = AttributedString(text)
        if let range = value.range(of: machine) {
            value[range].foregroundColor = UIColor.label
            let font = UIFont.preferredFont(forTextStyle: .footnote)
            value[range].font = UIFont.boldSystemFont(ofSize: font.pointSize)
        }
        attributedSubtitle = value
    }
}
