import UIKit

final class ReviewBodyCell: UITableViewCell, UITextViewDelegate {
    private let heading = UILabel()
    private let body = UITextView()
    private let reactions = UIButton(type: .system)
    private let edit = UIButton(type: .system)
    var onEdit: (() -> Void)? { didSet { edit.isHidden = onEdit == nil } }
    private var renderTask: Task<Void, Never>?
    private var markdown = ""
    private var renderedWidth: CGFloat = 0
    private var category: UIContentSizeCategory?

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .appBackground
        selectionStyle = .none
        NotificationCenter.default.addObserver(self, selector: #selector(refreshSizes), name: ReadingSizes.didChange, object: nil)
        heading.font = .preferredFont(forTextStyle: .footnote)
        heading.adjustsFontForContentSizeCategory = true
        heading.textColor = .secondaryLabel
        heading.numberOfLines = 0
        body.isEditable = false
        body.isScrollEnabled = false
        body.backgroundColor = .clear
        body.textContainerInset = .zero
        body.textContainer.lineFragmentPadding = 0
        body.delegate = self
        reactions.contentHorizontalAlignment = .leading
        reactions.showsMenuAsPrimaryAction = true
        reactions.isHidden = true
        edit.isHidden = true
        edit.contentHorizontalAlignment = .leading
        edit.addAction(UIAction { [weak self] _ in self?.onEdit?() }, for: .touchUpInside)
        edit.setTitle(String(localized: "Edit comment"), for: .normal)
        let stack = UIStackView(arrangedSubviews: [heading, body, reactions, edit])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)
        let margins = contentView.layoutMarginsGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: margins.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: margins.trailingAnchor),
            stack.topAnchor.constraint(equalTo: margins.topAnchor),
            stack.bottomAnchor.constraint(equalTo: margins.bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func displayReactions(_ value: ReviewReactions?, enabled: Bool, toggle: @escaping (String) -> Void) {
        reactions.isHidden = value == nil
        reactions.menu = nil
        guard let value else { return }
        let summary = ReviewReactions.choices.compactMap { content, emoji -> String? in
            guard let count = value.counts[content] else { return nil }
            return "\(emoji) \(count.total)" + (count.mine ? " ✓" : "")
        }.joined(separator: "   ")
        var config = UIButton.Configuration.plain()
        config.contentInsets = .init(top: 6, leading: 0, bottom: 6, trailing: 0)
        config.image = value.canReact ? UIImage(systemName: "face.smiling") : nil
        config.imagePadding = 6
        config.title = summary.isEmpty ? String(localized: "Reactions") : summary
        config.titleLineBreakMode = .byWordWrapping
        reactions.configuration = config
        reactions.isEnabled = enabled
        reactions.accessibilityLabel = String(localized: "Reactions")
        reactions.accessibilityValue = summary
        reactions.menu = UIMenu(children: ReviewReactions.choices.compactMap { content, emoji in
            let count = value.counts[content]
            guard value.canReact || count != nil else { return nil }
            let title = emoji + (count.map { "   \($0.total)" } ?? "")
            let action = UIAction(title: title, attributes: value.canReact ? [] : .disabled,
                                  state: count?.mine == true ? .on : .off) { _ in toggle(content) }
            action.subtitle = count?.actors.prefix(3).joined(separator: ", ")
            return action
        })
    }

    func display(title: String, markdown: String, width: CGFloat) {
        heading.text = title
        heading.isHidden = title.isEmpty
        body.isHidden = markdown.isEmpty
        if self.markdown != markdown {
            self.markdown = markdown
            renderedWidth = 0
        }
        render(width: width - contentView.layoutMargins.left - contentView.layoutMargins.right)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        render(width: body.bounds.width)
    }

    @objc private func refreshSizes() {
        renderedWidth = 0
        setNeedsLayout()
    }

    private func render(width: CGFloat) {
        let width = width.rounded(.down)
        let size = traitCollection.preferredContentSizeCategory
        guard width > 0, width != renderedWidth || category != size else { return }
        renderTask?.cancel()
        category = size
        renderedWidth = width
        let sizes = ReadingSizes.current
        body.font = sizes.bodyFont(for: size)
        body.textColor = .label
        body.text = markdown
        guard !markdown.isEmpty else { return }
        renderTask = Task { [weak self, markdown] in
            let rendered = await Self.format(markdown, category: size, width: width, sizes: sizes)
            guard !Task.isCancelled else { return }
            self?.body.attributedText = rendered
            self?.contentView.invalidateIntrinsicContentSize()
        }
    }

    nonisolated private static func format(_ markdown: String, category: UIContentSizeCategory, width: CGFloat, sizes: ReadingSizes) async -> NSAttributedString {
        ChatMarkdown.render(markdown, category: category, width: width, sizes: sizes)
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        return ["https", "http"].contains(url.scheme?.lowercased()) ? defaultAction : nil
    }
}
