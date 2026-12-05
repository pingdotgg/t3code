import UIKit

final class MarkdownTextView: UITextView, UIDragInteractionDelegate {
    private let storage = NSTextStorage()
    private var controls: [MarkdownAccessory: (button: UIButton, handle: UIImageView?, task: Task<Void, Never>?)] = [:]
    var accessibilityOpenURL: ((URL) -> Void)?
    var accessibilityBeginReading: (() -> Void)?
    private let reading = MarkdownAccessibility()

    private var usesReadingWindow: Bool { storage.length > 4096 || bounds.height > 2048 }

    override var isAccessibilityElement: Bool {
        get { usesReadingWindow ? false : super.isAccessibilityElement }
        set { super.isAccessibilityElement = newValue }
    }

    override var accessibilityElements: [Any]? {
        get { usesReadingWindow ? reading.elements(in: self) : super.accessibilityElements }
        set { super.accessibilityElements = newValue }
    }

    override var accessibilityValue: String? {
        get { usesReadingWindow ? nil : super.accessibilityValue }
        set { super.accessibilityValue = newValue }
    }

    override var accessibilityAttributedValue: NSAttributedString? {
        get { usesReadingWindow ? nil : super.accessibilityAttributedValue }
        set { super.accessibilityAttributedValue = newValue }
    }

    init() {
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        let layout = MarkdownLayoutManager()
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        super.init(frame: .zero, textContainer: container)
        // Disabling scrolling makes UITextView resize its text container and lay
        // out the entire reply whenever a streamed line changes the cell height.
        // Keep the unbounded container and let the timeline own the pan gesture.
        panGestureRecognizer.isEnabled = false
        scrollsToTop = false
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        textContainerInset = .zero
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        NotificationCenter.default.addObserver(reading, selector: #selector(MarkdownAccessibility.invalidate),
                                               name: NSTextStorage.didProcessEditingNotification, object: storage)
    }

    required init?(coder: NSCoder) { fatalError() }

    func updateAccessories(
        _ accessories: [MarkdownAccessory: CGRect], thumbnail: ((URL) async -> UIImage?)? = nil, open: ((URL) -> Void)? = nil
    ) {
        guard !controls.isEmpty || !accessories.isEmpty else { return }
        for (key, control) in controls where accessories[key] == nil {
            control.task?.cancel()
            control.button.removeFromSuperview()
            control.handle?.removeFromSuperview()
            controls.removeValue(forKey: key)
        }
        for accessory in accessories.keys where controls[accessory] == nil {
            let button = UIButton(type: .system)
            if let url = accessory.image, let thumbnail {
                button.accessibilityLabel = (WorkspaceLink(url).path as NSString).lastPathComponent
                button.setImage(UIImage(systemName: "photo"), for: .normal)
                button.tintColor = UIColor(white: 0.72, alpha: 1)
                button.backgroundColor = UIColor(white: 0.105, alpha: 1)
                button.layer.cornerRadius = 10
                button.clipsToBounds = true
                button.addAction(UIAction { _ in open?(url) }, for: .touchUpInside)
                let task = Task { [weak button] in
                    guard let image = await thumbnail(url), !Task.isCancelled, let button else { return }
                    button.setImage(nil, for: .normal)
                    let preview = UIImageView(image: image)
                    preview.frame = button.bounds
                    preview.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                    preview.contentMode = .scaleAspectFit
                    button.addSubview(preview)
                }
                controls[accessory] = (button, nil, task)
            } else {
                guard accessory.image == nil else { continue }
                button.tintColor = UIColor(white: 0.72, alpha: 1)
                button.accessibilityLabel = String(localized: "Copy code")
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
                button.menu = UIMenu(children: [copy, markdown])
                // Holding Copy opens its menu before UIKit can lift the drag.
                let handle = UIImageView(image: UIImage(systemName: "line.3.horizontal"))
                handle.contentMode = .center
                handle.tintColor = button.tintColor
                handle.isUserInteractionEnabled = true
                handle.isAccessibilityElement = true
                let label = String(localized: "Drag code")
                handle.accessibilityLabel = label
                handle.accessibilityDragSourceDescriptors = [
                    UIAccessibilityLocationDescriptor(name: label, point: CGPoint(x: 22, y: 22), in: handle)
                ]
                let drag = UIDragInteraction(delegate: self)
                drag.isEnabled = true
                handle.addInteraction(drag)
                controls[accessory] = (button, handle, nil)
            }
        }
    }

    private func code(for view: UIView?) -> MarkdownCodeBlock? {
        guard let view, let accessory = controls.first(where: {
            $0.value.button === view || $0.value.handle === view
        })?.key else { return nil }
        return MarkdownCodeBlock(storage, at: accessory.index)
    }

    func dragInteraction(_ interaction: UIDragInteraction, itemsForBeginning session: UIDragSession) -> [UIDragItem] {
        guard let block = code(for: interaction.view) else { return [] }
        return [UIDragItem(itemProvider: NSItemProvider(object: block.source as NSString))]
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
                if !handle.isHidden { handle.frame = control.button.frame.offsetBy(dx: -44, dy: 0) }
            }
        }
    }
}

private final class MarkdownLayoutManager: NSLayoutManager {
    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        // TextKit can draw a slice of a block. Use its actual first and last lines
        // so that tile boundaries never get rounded corners.
        if let storage = textStorage, let container = textContainers.first {
            let visible = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
            let all = NSRange(location: 0, length: storage.length)
            storage.enumerateAttribute(.chatCodeSurface, in: visible) { value, range, _ in
                guard value != nil else { return }
                var block = NSRange()
                _ = storage.attribute(.chatCodeSurface, at: range.location, longestEffectiveRange: &block, in: all)
                let glyphs = self.glyphRange(forCharacterRange: block, actualCharacterRange: nil)
                guard glyphs.length > 0 else { return }
                let top = self.lineFragmentUsedRect(forGlyphAt: glyphs.location, effectiveRange: nil).minY
                let bottom = self.lineFragmentUsedRect(forGlyphAt: NSMaxRange(glyphs) - 1, effectiveRange: nil).maxY
                let start = block.location == 0 ? top : top - 4
                let end = NSMaxRange(block) == storage.length ? bottom : bottom + 4
                let rect = CGRect(x: origin.x, y: origin.y + start, width: container.size.width, height: end - start)
                UIColor(white: 0.105, alpha: 1).setFill()
                UIBezierPath(roundedRect: rect, cornerRadius: 7).fill()
            }
        }
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
    }
}
