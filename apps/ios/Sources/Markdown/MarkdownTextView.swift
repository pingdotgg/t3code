import UIKit

final class MarkdownLayout {
    let storage = NSTextStorage()
    let manager: NSLayoutManager = MarkdownLayoutManager()
    let container: NSTextContainer

    init(width: CGFloat) {
        container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
    }
}

final class MarkdownTextView: AccessibleTextView, UIDragInteractionDelegate {
    private struct Controls {
        let button: UIButton
        var handle: UIView?
        var insert: UIButton?
        var task: Task<Void, Never>?
    }

    private let storage: NSTextStorage
    private var controls: [MarkdownAccessory: Controls] = [:]
    private var replyTime: String?

    // A growing reply must keep the same accessibility elements when it passes
    // the height where a file reader would switch to a window of paragraphs.
    override var usesReadingWindow: Bool { !isEditable }

    override var readingScroll: UIScrollView? {
        var ancestor = superview
        while let view = ancestor {
            if let scroll = view as? UIScrollView { return scroll }
            ancestor = view.superview
        }
        return nil
    }

    init(layout: MarkdownLayout = MarkdownLayout(width: 0), height: CGFloat = 0) {
        storage = layout.storage
        let container = layout.container
        let frame = CGRect(x: 0, y: 0, width: container.size.width, height: height)
        super.init(frame: frame, textContainer: container)
        // Disabling scrolling makes UITextView resize its text container and lay
        // out the entire reply whenever a streamed line changes the cell height.
        // Keep the unbounded container and let the timeline own the pan gesture.
        panGestureRecognizer.isEnabled = false
        scrollsToTop = false
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        textContainerInset = .zero
        if frame.width == 0 { container.widthTracksTextView = true }
        for change in [FileRecoveryButton.editorChanged, TerminalViewController.insertionChanged] {
            NotificationCenter.default.addObserver(self, selector: #selector(updateInsertButtons), name: change, object: nil)
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        updateInsertButtons()
    }

    func updateAccessories(
        _ accessories: [MarkdownAccessory: CGRect], replyTime: String? = nil,
        thumbnail: ((URL) async -> UIImage?)? = nil, open: ((URL) -> Void)? = nil
    ) {
        guard !controls.isEmpty || !accessories.isEmpty else { return }
        for (key, control) in controls where accessories[key] == nil {
            control.task?.cancel()
            control.button.removeFromSuperview()
            control.handle?.removeFromSuperview()
            control.insert?.removeFromSuperview()
            controls.removeValue(forKey: key)
        }
        if self.replyTime != replyTime {
            self.replyTime = replyTime
            for (key, control) in controls where key.image == nil {
                control.button.accessibilityLabel = codeLabel(String(localized: "Copy code"), for: key)
                control.insert?.accessibilityLabel = codeLabel(String(localized: "Insert"), for: key)
            }
        }
        for accessory in accessories.keys where controls[accessory] == nil {
            if let url = accessory.image, let thumbnail {
                let path = WorkspaceLink(url).path as NSString
                let movie = AttachmentPreview.isMovie(path.pathExtension)
                let button = AttachmentButton(type: .system)
                button.accessibilityLabel = path.lastPathComponent
                if movie { button.accessibilityHint = String(localized: "Play preview") }
                button.setImage(UIImage(systemName: movie ? "play.circle" : "photo"), for: .normal)
                button.tintColor = .secondaryLabel
                button.backgroundColor = .appPanel
                button.layer.cornerRadius = 10
                button.clipsToBounds = true
                button.addAction(UIAction { _ in open?(url) }, for: .touchUpInside)
                let task = Task { [weak button] in
                    guard let image = await thumbnail(url), !Task.isCancelled, let button else { return }
                    button.show(image, movie: movie)
                }
                controls[accessory] = Controls(button: button, task: task)
            } else {
                guard accessory.image == nil else { continue }
                let button = TrailingMenuButton(type: .system)
                button.tintColor = .secondaryLabel
                button.setPreferredSymbolConfiguration(.init(pointSize: 15, weight: .regular), forImageIn: .normal)
                button.accessibilityIdentifier = "code.copy"
                button.accessibilityLabel = codeLabel(String(localized: "Copy code"), for: accessory)
                button.setImage(UIImage(systemName: "doc.on.doc"), for: .normal)
                let copy = UIAction(title: String(localized: "Copy code"), image: UIImage(systemName: "doc.on.doc")) {
                    [weak self, weak button] _ in
                    guard let block = self?.code(for: button) else { return }
                    UIPasteboard.general.string = block.source
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    button?.setImage(UIImage(systemName: "checkmark"), for: .normal)
                    Task { [weak button] in
                        try? await Task.sleep(for: .seconds(1.2))
                        button?.setImage(UIImage(systemName: "doc.on.doc"), for: .normal)
                    }
                }
                let markdown = UIAction(title: String(localized: "Copy as Markdown"), image: UIImage(systemName: "doc.text")) {
                    [weak self, weak button] _ in
                    guard let block = self?.code(for: button) else { return }
                    UIPasteboard.general.string = block.markdown
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                }
                button.addAction(copy, for: .touchUpInside)
                button.menu = UIMenu(children: [insertion(for: button), copy, markdown])
                // Drag the language label. A long press on Copy belongs to its menu.
                let handle = UIView()
                handle.isAccessibilityElement = true
                let label = String(localized: "Drag code")
                handle.accessibilityLabel = label
                handle.accessibilityDragSourceDescriptors = [
                    UIAccessibilityLocationDescriptor(name: label, point: CGPoint(x: 22, y: 22), in: handle)
                ]
                let drag = UIDragInteraction(delegate: self)
                drag.isEnabled = true
                handle.addInteraction(drag)
                controls[accessory] = Controls(button: button, handle: handle)
            }
        }
    }

    private func codeLabel(_ action: String, for block: MarkdownAccessory) -> String {
        let title = block.codeNumber > 1 ? action + " " + block.codeNumber.formatted() : action
        return replyTime.map { title + ", " + $0 } ?? title
    }

    private func insertion(for button: UIButton) -> UIDeferredMenuElement {
        .uncached { [weak self, weak button] finish in
            guard let self, let button else { return finish([]) }
            let action = SourceFileViewController.insertionAction(from: self) { [weak self, weak button] in
                self?.code(for: button)?.source
            }
            let terminal = code(for: button).flatMap { block in
                ChatController.terminalInsertion(from: self, code: block.source) { [weak self, weak button] in
                    guard let self, window != nil, let source = code(for: button)?.source else { return false }
                    return source.utf8.elementsEqual(block.source.utf8)
                }
            }
            finish([action, terminal].compactMap { $0 })
        }
    }

    func inlineCode(at index: Int) -> String? {
        let all = NSRange(location: 0, length: storage.length)
        var range = NSRange()
        guard NSLocationInRange(index, all),
              storage.attribute(.chatInlineCode, at: index, longestEffectiveRange: &range, in: all) != nil
        else { return nil }
        return (storage.string as NSString).substring(with: range)
    }

    func commandAction(_ command: String, at index: Int) -> UIAction? {
        ChatController.terminalInsertion(from: self, code: command) { [weak self] in
            guard let self, window != nil, let current = inlineCode(at: index),
                  storage.attribute(.textItemTag, at: index, effectiveRange: nil) as? String == command else { return false }
            return current.utf8.elementsEqual(command.utf8)
        }
    }

    func commandActions(in range: NSRange) -> [UIAccessibilityCustomAction] {
        var actions: [UIAccessibilityCustomAction] = []
        storage.enumerateAttribute(.textItemTag, in: range) { tag, part, _ in
            guard let command = tag as? String, let review = self.commandAction(command, at: part.location) else { return }
            actions.append(UIAccessibilityCustomAction(name: "\(review.title) \(command)") { [weak self] _ in
                review.performWithSender(self, target: nil)
                return true
            })
        }
        return actions
    }

    @objc private func updateInsertButtons() {
        lazy var editor = SourceFileViewController.canInsert(from: self)
        lazy var terminal = ChatController.terminalTarget(from: self) != nil
        let width = MarkdownAccessory.insertWidth
        for (accessory, control) in controls {
            guard let handle = control.handle, !handle.isHidden, let cell = handle.superview,
                  control.button.frame.minX - handle.frame.maxX >= width,
                  editor || (accessory.isCommand && terminal) else {
                control.insert?.isHidden = true
                continue
            }
            let insert: UIButton
            if let existing = control.insert {
                insert = existing
            } else {
                insert = TrailingMenuButton(type: .system)
                insert.setTitle(String(localized: "Insert"), for: .normal)
                insert.titleLabel?.font = .preferredFont(forTextStyle: .subheadline)
                insert.titleLabel?.adjustsFontForContentSizeCategory = true
                insert.titleLabel?.adjustsFontSizeToFitWidth = true
                insert.accessibilityIdentifier = "code.insert"
                insert.accessibilityLabel = codeLabel(String(localized: "Insert"), for: accessory)
                insert.menu = UIMenu(children: [insertion(for: control.button)])
                insert.showsMenuAsPrimaryAction = true
                controls[accessory]?.insert = insert
            }
            if insert.superview !== cell { cell.addSubview(insert) }
            let copy = control.button.frame
            insert.frame = CGRect(x: copy.minX - width, y: copy.minY, width: width, height: copy.height)
            insert.isHidden = false
        }
    }

    func codeAccessory(for view: UIView?) -> MarkdownAccessory? {
        guard let view else { return nil }
        return controls.first { entry in
            guard let handle = entry.value.handle else { return false }
            return view.isDescendant(of: handle) || view.isDescendant(of: entry.value.button)
                || entry.value.insert.map { view.isDescendant(of: $0) } == true
        }?.key
    }

    private func code(for view: UIView?) -> MarkdownCodeBlock? {
        guard let accessory = codeAccessory(for: view) else { return nil }
        return MarkdownCodeBlock(storage, at: accessory.index)
    }

    func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: UIDragSession) -> [UIDragItem] {
        guard let block = code(for: interaction.view) else { return [] }
        let item = UIDragItem(itemProvider: NSItemProvider(object: block.source as NSString))
        let prefix = block.source.prefix(512)
        let text = prefix.trimmingCharacters(in: .newlines) + (prefix.endIndex == block.source.endIndex ? "" : "…")
        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let excerpt = ChatCode.highlight(text, language: block.language, font: font)
        let traits = traitCollection
        item.previewProvider = {
            let label = UILabel()
            label.attributedText = excerpt
            let limit = CGSize(width: 280, height: 160)
            label.numberOfLines = Int(limit.height / font.lineHeight)
            label.lineBreakMode = .byTruncatingTail
            let size = label.sizeThatFits(limit)
            label.frame = CGRect(x: 12, y: 10, width: min(size.width, limit.width), height: min(size.height, limit.height)).integral
            let view = UIView(frame: label.frame.insetBy(dx: -12, dy: -10))
            view.overrideUserInterfaceStyle = traits.userInterfaceStyle
            view.backgroundColor = UIColor.appPanel.resolvedColor(with: traits)
            view.layer.cornerRadius = 10
            view.layer.borderWidth = 1
            view.layer.borderColor = UIColor.separator.resolvedColor(with: traits).cgColor
            view.addSubview(label)
            let parameters = UIDragPreviewParameters()
            parameters.visiblePath = UIBezierPath(roundedRect: view.bounds, cornerRadius: 10)
            return UIDragPreview(view: view, parameters: parameters)
        }
        return [item]
    }

    func dragInteraction(_ interaction: UIDragInteraction, previewForLifting item: UIDragItem,
                         session: UIDragSession) -> UITargetedDragPreview? {
        guard let handle = interaction.view, let window = handle.window, let preview = item.previewProvider?() else { return nil }
        let frame = handle.convert(handle.bounds, to: window)
        // Leave room for UIKit to enlarge the preview during the lift.
        let bounds = window.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 16, dy: 16)
        let size = preview.view.bounds.size
        let x = bounds.width < size.width ? bounds.midX :
            min(max(frame.midX, bounds.minX + size.width / 2), bounds.maxX - size.width / 2)
        let above = frame.minY - size.height / 2
        let below = frame.maxY + size.height / 2
        let y = above - size.height / 2 >= bounds.minY ? above : min(below, bounds.maxY - size.height / 2)
        let target = UIDragPreviewTarget(container: window, center: CGPoint(x: x, y: y))
        return UITargetedDragPreview(view: preview.view, parameters: preview.parameters, target: target)
    }

    func dragInteraction(_ interaction: UIDragInteraction, prefersFullSizePreviewsFor session: UIDragSession) -> Bool {
        true
    }

    func dragInteraction(_ interaction: UIDragInteraction, sessionAllowsMoveOperation session: UIDragSession) -> Bool {
        false
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if contentOffset != .zero { contentOffset = .zero }
    }

    // UITextView moves its subviews while resizing. Keep the buttons in the cell.
    func layoutAccessories(_ lines: [MarkdownAccessory: CGRect], in cell: UIView) {
        for (accessory, control) in controls {
            guard let line = lines[accessory] else { continue }
            if control.button.superview !== cell { cell.addSubview(control.button) }
            let rect = accessory.image == nil
                ? CGRect(x: bounds.width - 44, y: line.minY, width: 44, height: max(44, line.height))
                : CGRect(x: 0, y: line.minY, width: bounds.width, height: max(1, line.height - 6))
            let visible = rect.intersection(CGRect(origin: .zero, size: bounds.size))
            control.button.isHidden = isHidden || visible.width < 44 || visible.height < 44
            if !control.button.isHidden { control.button.frame = visible.offsetBy(dx: frame.minX, dy: frame.minY) }
            if let handle = control.handle {
                if handle.superview !== cell { cell.addSubview(handle) }
                handle.isHidden = control.button.isHidden || visible.minX < 44
                if !handle.isHidden {
                    let width = max(44, min(128, visible.minX - MarkdownAccessory.insertWidth))
                    handle.frame = CGRect(x: frame.minX, y: control.button.frame.minY, width: width, height: visible.height)
                }
            }
        }
        updateInsertButtons()
    }
}

private final class MarkdownLayoutManager: NSLayoutManager, NSLayoutManagerDelegate {
    override init() {
        super.init()
        delegate = self
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func layoutManager(_ layoutManager: NSLayoutManager, shouldBreakLineByWordBeforeCharacterAt index: Int) -> Bool {
        guard let text = textStorage?.mutableString else { return true }
        return ChatCode.canBreakLine(before: index, in: text)
    }

    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        if glyphsToShow.length > 0, let storage = textStorage, let container = textContainers.first {
            // Include one character on each neighboring line. Its line rect keeps
            // rounded corners outside the tile without scanning the whole block.
            var first = NSRange(), last = NSRange()
            _ = lineFragmentRect(forGlyphAt: glyphsToShow.location, effectiveRange: &first)
            _ = lineFragmentRect(forGlyphAt: NSMaxRange(glyphsToShow) - 1, effectiveRange: &last)
            let lines = characterRange(forGlyphRange: NSUnionRange(first, last), actualGlyphRange: nil)
            let lower = max(0, lines.location - 1)
            let upper = min(storage.length, NSMaxRange(lines) + 1)
            storage.enumerateAttribute(.chatCodeSurface, in: NSRange(location: lower, length: upper - lower)) { value, block, _ in
                guard value != nil else { return }
                let glyphs = self.glyphRange(forCharacterRange: block, actualCharacterRange: nil)
                guard glyphs.length > 0 else { return }
                let top = self.lineFragmentUsedRect(forGlyphAt: glyphs.location, effectiveRange: nil).minY
                let bottom = self.lineFragmentUsedRect(forGlyphAt: NSMaxRange(glyphs) - 1, effectiveRange: nil).maxY
                let start = block.location == 0 ? top : top - 4
                let end = NSMaxRange(block) == storage.length ? bottom : bottom + 4
                let rect = CGRect(x: origin.x, y: origin.y + start, width: container.size.width, height: end - start)
                UIColor.appPanel.setFill()
                UIBezierPath(roundedRect: rect, cornerRadius: 12).fill()
            }
        }
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
    }
}
