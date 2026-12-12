import UIKit
import UniformTypeIdentifiers

final class ComposerEditor: UITextView, UITextDropDelegate {
    var submit: ((_ alternate: Bool) -> Void)?
    var returnKey = ComposerReturnKey.send
    var submitTitle = String(localized: "Send")
    var alternateTitle: String?
    weak var completions: ComposerStrip?
    var dismissCompletions: (() -> Void)?
    var pasteImages: (([NSItemProvider], NSRange) -> Void)?
    var pasteText: ((String) -> Bool)?
    let placeholder = UILabel()
    var maximumHeight: CGFloat = 152 {
        didSet { if maximumHeight != oldValue { invalidateIntrinsicContentSize() } }
    }

    init() {
        super.init(frame: .zero, textContainer: nil)
        accessibilityIdentifier = "composer.editor"
        accessibilityLabel = String(localized: "Message")
        backgroundColor = .appPanel
        textColor = .appText
        updateFont()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        autocapitalizationType = .sentences
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        textDropDelegate = self
        alwaysBounceVertical = false
        scrollsToTop = false
        contentInsetAdjustmentBehavior = .never
        textContainer.lineFragmentPadding = 0
        textContainerInset = UIEdgeInsets(top: 11, left: 4, bottom: 11, right: 4)
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        placeholder.textColor = .appText.withAlphaComponent(0.68)
        placeholder.isAccessibilityElement = false
        addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: frameLayoutGuide.leadingAnchor, constant: textContainerInset.left),
            placeholder.trailingAnchor.constraint(equalTo: frameLayoutGuide.trailingAnchor, constant: -textContainerInset.right),
            placeholder.topAnchor.constraint(equalTo: frameLayoutGuide.topAnchor, constant: textContainerInset.top)
        ])
        setContentCompressionResistancePriority(.required, for: .vertical)
        setContentHuggingPriority(.defaultHigh, for: .vertical)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    @objc private func updateFont() {
        font = ReadingSizes.current.bodyFont(for: traitCollection.preferredContentSizeCategory)
        placeholder.font = font
        invalidateIntrinsicContentSize()
    }

    private func height(for content: CGSize) -> CGFloat {
        let oneLine = ceil((font?.lineHeight ?? 20) + textContainerInset.top + textContainerInset.bottom)
        return max(44, oneLine, min(ceil(content.height), maximumHeight))
    }

    override var contentSize: CGSize {
        didSet {
            if height(for: oldValue) != height(for: contentSize) { invalidateIntrinsicContentSize() }
        }
    }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: height(for: contentSize))
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return isEditable }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        guard isEditable else { return }
        if UIPasteboard.general.hasImages {
            let images = UIPasteboard.general.itemProviders.filter {
                $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
            }
            if !images.isEmpty { pasteImages?(images, selectedRange); return }
        }
        if let text = UIPasteboard.general.strings?.joined(), pasteText?(text) == true { return }
        super.paste(sender)
    }

    @objc private func pasteInline(_ sender: UIKeyCommand) {
        guard isEditable, markedTextRange == nil else { return }
        super.paste(sender)
    }

    private func images(_ providers: [NSItemProvider]) -> Bool {
        !providers.isEmpty && providers.allSatisfy { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
    }

    override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
        isEditable && (images(itemProviders) || super.canPaste(itemProviders))
    }

    override func paste(itemProviders: [NSItemProvider]) {
        guard isEditable else { return }
        if images(itemProviders) { pasteImages?(itemProviders, selectedRange) }
        else { super.paste(itemProviders: itemProviders) }
    }

    func textDroppableView(_ view: UIView & UITextDroppable, proposalForDrop drop: UITextDropRequest) -> UITextDropProposal {
        guard isEditable else { return UITextDropProposal(operation: .cancel) }
        guard images(drop.dropSession.items.map(\.itemProvider)) else { return drop.suggestedProposal }
        let proposal = UITextDropProposal(operation: .copy)
        proposal.dropAction = .insert
        proposal.dropPerformer = .delegate
        return proposal
    }

    func textDroppableView(_ view: UIView & UITextDroppable, willPerformDrop drop: UITextDropRequest) {
        let providers = drop.dropSession.items.map(\.itemProvider)
        guard isEditable, images(providers) else { return }
        let location = offset(from: beginningOfDocument, to: drop.dropPosition)
        pasteImages?(providers, NSRange(location: location, length: 0))
    }

    override var keyCommands: [UIKeyCommand]? {
        var commands = super.keyCommands ?? []
        guard isEditable, markedTextRange == nil else { return commands }
        let paste = UIKeyCommand(title: String(localized: "Paste as Text"), action: #selector(pasteInline(_:)),
                                 input: "v", modifierFlags: [.command, .shift])
        paste.wantsPriorityOverSystemBehavior = true
        commands.append(paste)
        if completions?.isHidden == false {
            for key in [UIKeyCommand.inputDownArrow, UIKeyCommand.inputUpArrow, UIKeyCommand.inputEscape, "\t"] {
                let command = UIKeyCommand(input: key, modifierFlags: [], action: #selector(complete(_:)))
                command.wantsPriorityOverSystemBehavior = true
                commands.append(command)
            }
        }
        for flags: UIKeyModifierFlags in [[], .shift, .command, [.command, .shift], [.command, .alternate]] {
            guard let action = returnAction(flags) else { continue }
            let command = UIKeyCommand(input: "\r", modifierFlags: flags, action: #selector(pressReturn(_:)))
            switch action {
            case .complete: break
            case .newline: command.discoverabilityTitle = String(localized: "Insert new line")
            case .send: command.discoverabilityTitle = submitTitle
            case .alternate: command.discoverabilityTitle = alternateTitle ?? submitTitle
            }
            command.wantsPriorityOverSystemBehavior = true
            commands.append(command)
        }
        return commands
    }

    private enum ReturnAction { case complete, newline, send, alternate }

    private func returnAction(_ flags: UIKeyModifierFlags) -> ReturnAction? {
        switch flags.intersection([.command, .shift, .alternate, .control]) {
        case []:
            if completions?.hasSelection == true { return .complete }
            return returnKey == .send ? .send : nil
        case .shift: return .newline
        case .command: return returnKey == .send ? .alternate : .send
        case [.command, .shift] where returnKey == .newline: return .alternate
        case [.command, .alternate] where alternateTitle != nil: return .alternate
        default: return nil
        }
    }

    @objc private func pressReturn(_ command: UIKeyCommand) {
        if let action = returnAction(command.modifierFlags) { performReturn(action) }
    }

    private func performReturn(_ action: ReturnAction) {
        guard isEditable, markedTextRange == nil else { return }
        switch action {
        case .complete: completions?.handle("\r")
        case .newline: insertText("\n")
        case .send: submit?(false)
        case .alternate: submit?(true)
        }
    }

    @objc private func complete(_ command: UIKeyCommand) {
        guard isEditable, markedTextRange == nil, let input = command.input else { return }
        if input == UIKeyCommand.inputEscape { dismissCompletions?() }
        else { completions?.handle(input) }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        if let key = presses.first?.key, isEditable, markedTextRange == nil {
            if key.keyCode == .keyboardEscape {
                if completions?.isHidden == false { dismissCompletions?() }
                else { resignFirstResponder() }
                return
            }
            if (key.keyCode == .keyboardReturnOrEnter || key.keyCode == .keypadEnter),
               let action = returnAction(key.modifierFlags) {
                performReturn(action)
                return
            }
        }
        super.pressesBegan(presses, with: event)
    }
}

final class ComposerStrip: UIScrollView {
    private let stack = UIStackView()
    private var fileViews: [UUID: UIView] = [:]
    private var selectedIndex: Int?
    var hasSelection: Bool { selectedIndex != nil && !isHidden }

    init() {
        super.init(frame: .zero)
        isHidden = true
        showsHorizontalScrollIndicator = false
        scrollsToTop = false
        contentInsetAdjustmentBehavior = .never
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.spacing = 4
        addSubview(stack)
        let height = heightAnchor.constraint(equalToConstant: 48)
        height.priority = .defaultHigh
        NSLayoutConstraint.activate([
            height,
            stack.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor, constant: 6),
            stack.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor, constant: -6),
            stack.heightAnchor.constraint(equalTo: frameLayoutGuide.heightAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(_ controls: [UIView]) {
        guard !controls.isEmpty || !isHidden else { return }
        selectedIndex = nil
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        controls.forEach(stack.addArrangedSubview)
        isHidden = controls.isEmpty
        contentOffset = .zero
    }

    func handle(_ input: String) {
        let buttons = stack.arrangedSubviews.compactMap { $0 as? UIButton }
        guard !isHidden, !buttons.isEmpty else { return }
        switch input {
        case "\r", "\t": buttons[selectedIndex ?? 0].sendActions(for: .touchUpInside)
        default:
            let down = input == UIKeyCommand.inputDownArrow
            let index = ((selectedIndex ?? (down ? -1 : 0)) + (down ? 1 : -1) + buttons.count) % buttons.count
            selectedIndex = index
            let button = buttons[index]
            button.configuration?.background.backgroundColor = .tertiarySystemFill
            for other in buttons where other !== button { other.configuration?.background.backgroundColor = .clear }
            scrollRectToVisible(button.convert(button.bounds, to: self), animated: !UIAccessibility.isReduceMotionEnabled)
        }
    }

    static func attachment(_ name: String, thumbnail: ComposerAttachment? = nil,
                           open: @escaping () -> Void, remove: @escaping () -> Void) -> UIView {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.gray()
        config.title = name
        config.titleLineBreakMode = .byTruncatingMiddle
        config.image = UIImage(systemName: thumbnail?.isImage == true ? "photo" : "doc")
        config.imagePadding = 6
        config.baseForegroundColor = .label
        button.configuration = config
        button.widthAnchor.constraint(lessThanOrEqualToConstant: 200).isActive = true
        button.addAction(UIAction { _ in open() }, for: .touchUpInside)
        if let thumbnail, thumbnail.isImage {
            Task { [weak button] in
                guard let image = await Task.detached(priority: .userInitiated, operation: { thumbnail.preview() }).value else { return }
                let scale = CGFloat(max(image.width, image.height)) / 36
                button?.configuration?.image = UIImage(cgImage: image, scale: scale, orientation: .up).withRenderingMode(.alwaysOriginal)
            }
        }
        let close = UIButton(type: .system)
        close.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
        close.tintColor = .secondaryLabel
        close.accessibilityLabel = String(localized: "Remove \(name)")
        close.widthAnchor.constraint(equalToConstant: 44).isActive = true
        close.addAction(UIAction { _ in remove() }, for: .touchUpInside)
        return UIStackView(arrangedSubviews: [button, close])
    }

    func show(_ files: [ComposerAttachment], open: @escaping (ComposerAttachment) -> Void,
              remove: @escaping (ComposerAttachment) -> Void) {
        let retained = Set(files.map(\.id))
        for (id, view) in fileViews where !retained.contains(id) {
            view.removeFromSuperview()
            fileViews[id] = nil
        }
        for (index, file) in files.enumerated() where fileViews[file.id] == nil {
            let item = Self.attachment(file.name, thumbnail: file, open: { open(file) }, remove: { remove(file) })
            stack.insertArrangedSubview(item, at: index)
            fileViews[file.id] = item
        }
        isHidden = files.isEmpty
    }
}
