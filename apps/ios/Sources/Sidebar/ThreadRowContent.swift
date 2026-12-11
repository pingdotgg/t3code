import UIKit

struct ThreadRowConfiguration: UIContentConfiguration, Equatable {
    let base: UIListContentConfiguration
    let lines: [[ThreadRowLayout.Part]]
    let date: String?

    func makeContentView() -> UIView & UIContentView { ThreadRowContent(self) }
    func updated(for state: UIConfigurationState) -> Self { self }
}

private final class ThreadRowContent: UIView, UIContentView {
    private let status = UIImageView()
    private let rows = UIStackView()
    private let note = UILabel()
    private let lines = (0..<3).map { _ in UIStackView() }
    private var heights: [NSLayoutConstraint] = []
    private var value: ThreadRowConfiguration

    var configuration: UIContentConfiguration {
        get { value }
        set {
            guard let next = newValue as? ThreadRowConfiguration, next != value else { return }
            value = next
            display()
        }
    }

    init(_ value: ThreadRowConfiguration) {
        self.value = value
        super.init(frame: .zero)
        status.contentMode = .center
        rows.axis = .vertical
        rows.spacing = 3
        for line in lines {
            line.spacing = 8
            rows.addArrangedSubview(line)
            // Empty lines also need a preferred height for a self-sizing table cell.
            let height = line.heightAnchor.constraint(equalToConstant: 0)
            height.priority = .defaultLow
            height.isActive = true
            heights.append(height)
        }
        rows.addArrangedSubview(note)
        for view in [status, rows] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            status.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            status.widthAnchor.constraint(equalToConstant: 16),
            status.centerYAnchor.constraint(equalTo: centerYAnchor),
            rows.leadingAnchor.constraint(equalTo: status.trailingAnchor, constant: 8),
            rows.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            rows.topAnchor.constraint(equalTo: topAnchor, constant: 9),
            rows.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -9),
            heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
        display()
    }

    required init?(coder: NSCoder) { nil }

    private func display() {
        let base = value.base
        status.preferredSymbolConfiguration = base.imageProperties.preferredSymbolConfiguration
        status.image = base.image
        status.tintColor = base.imageProperties.tintColor
        let font = base.secondaryTextProperties.font
        note.font = font
        note.textColor = .secondaryLabel
        note.numberOfLines = base.secondaryTextProperties.numberOfLines
        if let attributed = base.secondaryAttributedText { note.attributedText = attributed }
        else { note.text = base.secondaryText }
        note.isHidden = note.text?.isEmpty != false
        for (i, line) in lines.enumerated() {
            line.isHidden = !value.lines.indices.contains(i)
            guard !line.isHidden else { continue }
            let parts = value.lines[i]
            heights[i].constant = parts.contains(where: \.reserveTwoLines)
                ? ceil(base.textProperties.font.lineHeight * 2) : ceil(font.lineHeight)
            while line.arrangedSubviews.count < parts.count { line.addArrangedSubview(UILabel()) }
            for (j, view) in line.arrangedSubviews.enumerated() {
                guard let label = view as? UILabel else { continue }
                label.isHidden = !parts.indices.contains(j)
                guard !label.isHidden else { continue }
                let part = parts[j]
                let title = part.item == .title
                let spacer = part.item == .spacer
                label.numberOfLines = title ? base.textProperties.numberOfLines : 1
                label.font = title ? base.textProperties.font : font
                label.textColor = title ? .label : .secondaryLabel
                label.lineBreakMode = part.item == .branch ? .byTruncatingMiddle : .byTruncatingTail
                label.setContentHuggingPriority(spacer ? .fittingSizeLevel : .defaultLow, for: .horizontal)
                label.setContentHuggingPriority(.init(248), for: .vertical)
                let fixed = part.iconOnly || part.item == .time
                label.setContentCompressionResistancePriority(fixed ? .init(751) : title ? .defaultHigh : .init(745),
                                                              for: .horizontal)
                if let symbol = part.symbol, let image = UIImage.workspaceIcon(symbol) {
                    let attachment = NSTextAttachment()
                    let size = ceil(font.capHeight + 3)
                    attachment.bounds = CGRect(x: 0, y: -2, width: size, height: size)
                    attachment.image = image.withTintColor(.secondaryLabel, renderingMode: .alwaysOriginal)
                    let text = NSMutableAttributedString(attachment: attachment)
                    if !part.iconOnly { text.append(NSAttributedString(string: " " + part.text)) }
                    label.attributedText = text
                } else {
                    label.text = title ? base.text : part.item == .time ? value.date : part.text
                }
            }
        }
    }
}
