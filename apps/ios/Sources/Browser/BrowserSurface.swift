import UIKit

final class BrowserSurface: UIView, UIScrollViewDelegate, UIKeyInput {
    let image = UIImageView()
    var send: ((JSON) -> Void)?
    var mark: ((CGPoint) -> Void)?
    var viewport = CGSize.zero { didSet { setNeedsLayout() } }
    var interactive = false {
        didSet {
            scroll.isScrollEnabled = interactive
            if interactive { cursor.isHidden = true }
            if !interactive {
                resignFirstResponder()
                probe = nil
                lastTap = nil
                copyDeadline = nil
                pasteRequest?.cancel()
            }
        }
    }
    private let scroll = UIScrollView()
    private let cursor = UIImageView(image: UIImage(systemName: "cursorarrow"))
    private let origin = CGPoint(x: 1_000_000, y: 1_000_000)
    private var previous = CGPoint.zero
    private var wheelPoint = CGPoint.zero
    private var probe: CGPoint?
    private var lastTap: (location: CGPoint, time: ContinuousClock.Instant, count: Int)?
    private var copyDeadline: ContinuousClock.Instant?
    private var pasteRequest: Progress?
    private var page: BrowserPage? { BrowserPage(viewport: viewport, bounds: bounds) }

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        pasteConfiguration = UIPasteConfiguration(forAccepting: NSString.self)
        image.contentMode = .scaleAspectFit
        image.isAccessibilityElement = true
        image.accessibilityLabel = String(localized: "Browser page")
        image.accessibilityHint = String(localized: "Use the keyboard button to type in the selected field.")
        image.accessibilityTraits = [.image, .allowsDirectInteraction]
        addSubview(image)
        cursor.tintColor = .systemBlue
        cursor.layer.shadowColor = UIColor.white.cgColor
        cursor.layer.shadowOpacity = 1
        cursor.layer.shadowRadius = 1
        cursor.layer.shadowOffset = .zero
        cursor.isHidden = true
        addSubview(cursor)

        // UIKit supplies momentum and trackpad scrolling. The host paints the actual page.
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentSize = CGSize(width: origin.x * 2, height: origin.y * 2)
        scroll.contentOffset = origin
        previous = origin
        scroll.delegate = self
        scroll.isDirectionalLockEnabled = true
        scroll.panGestureRecognizer.allowedScrollTypesMask = .all
        scroll.panGestureRecognizer.addTarget(self, action: #selector(pan))
        let tap = UITapGestureRecognizer(target: self, action: #selector(tap(_:)))
        let press = UILongPressGestureRecognizer(target: self, action: #selector(markPoint))
        tap.require(toFail: press)
        scroll.addGestureRecognizer(tap)
        scroll.addGestureRecognizer(press)
        addSubview(scroll)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        image.frame = page?.frame ?? bounds
        scroll.frame = bounds
    }

    func pointer(x: CGFloat, y: CGFloat) {
        guard !interactive, let page else { cursor.isHidden = true; return }
        cursor.isHidden = false
        cursor.frame = CGRect(x: page.frame.minX + x / page.ratio, y: page.frame.minY + y / page.ratio,
                              width: 18, height: 22)
    }

    func reset() {
        interactive = false
        image.image = nil
        viewport = .zero
        cursor.isHidden = true
    }

    @objc private func pan(_ gesture: UIPanGestureRecognizer) {
        if gesture.state == .began {
            probe = nil
            lastTap = nil
            wheelPoint = gesture.location(in: self)
        }
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        let offset = scrollView.contentOffset
        let dx = offset.x - previous.x
        let dy = offset.y - previous.y
        previous = offset
        guard interactive, (dx != 0 || dy != 0), let page else { return }
        let point = page.point(wheelPoint) ?? CGPoint(x: viewport.width / 2, y: viewport.height / 2)
        send?(["type": "wheel", "x": .number(point.x), "y": .number(point.y), "modifiers": 0,
               "deltaX": .number(dx * page.ratio), "deltaY": .number(dy * page.ratio)])
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        previous = origin
        scrollView.contentOffset = origin
    }

    @objc private func markPoint(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began, let point = page?.point(gesture.location(in: self)), let mark else { return }
        UIImpactFeedbackGenerator(style: .light, view: self).impactOccurred()
        mark(point)
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        let location = gesture.location(in: self)
        guard interactive, let point = page?.point(location) else { return }
        let now = ContinuousClock.now
        var count = 1
        if let lastTap, now - lastTap.time < .milliseconds(500),
           hypot(location.x - lastTap.location.x, location.y - lastTap.location.y) < 12 {
            count = lastTap.count + 1
        }
        lastTap = (location, now, count)
        probe = CGPoint(x: floor(point.x), y: floor(point.y))
        let x = JSON.number(floor(point.x)), y = JSON.number(floor(point.y))
        send?(["type": "probe", "x": x, "y": y])
        for action in ["move", "down", "up"] {
            send?(["type": "mouse", "action": .string(action), "x": x, "y": y, "modifiers": 0,
                   "button": action == "move" ? "none" : "left", "buttons": action == "down" ? 1 : 0,
                   "clickCount": action == "move" ? 0 : .number(Double(count))])
        }
    }

    func respondToProbe(x: CGFloat, y: CGFloat, editable: Bool) {
        guard interactive, probe == CGPoint(x: x, y: y) else { return }
        probe = nil
        if editable { becomeFirstResponder() } else { resignFirstResponder() }
    }

    override var canBecomeFirstResponder: Bool { interactive }
    var hasText: Bool { true }
    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var smartDashesType: UITextSmartDashesType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var spellCheckingType: UITextSpellCheckingType = .no

    func insertText(_ text: String) {
        if text == "\n" || text == "\r" { key("Enter", 13) }
        else if !text.isEmpty { send?(["type": "text", "text": .string(text)]) }
    }

    func deleteBackward() { key("Backspace", 8) }

    override func selectAll(_ sender: Any?) { key("a", 65, code: "KeyA", modifiers: 4) }

    override func copy(_ sender: Any?) {
        guard interactive else { return }
        copyDeadline = .now + .seconds(5)
        key("c", 67, code: "KeyC", modifiers: 4)
    }

    func receiveCopy(_ text: String) {
        guard interactive, let deadline = copyDeadline, .now < deadline, !text.isEmpty else { return }
        copyDeadline = nil
        UIPasteboard.general.string = text
    }

    override func paste(_ sender: Any?) {
        guard interactive else { return }
        paste(itemProviders: UIPasteboard.general.itemProviders)
    }

    override func paste(itemProviders: [NSItemProvider]) {
        guard interactive, let provider = itemProviders.first(where: { $0.canLoadObject(ofClass: NSString.self) }) else { return }
        pasteRequest?.cancel()
        let generation = UUID()
        pasteGeneration = generation
        pasteRequest = provider.loadObject(ofClass: NSString.self) { [weak self] object, _ in
            guard let value = object as? String, !value.isEmpty else { return }
            Task { @MainActor [weak self] in
                guard let self, interactive, pasteGeneration == generation, pasteRequest?.isCancelled == false else { return }
                send?(["type": "text", "text": .string(value)])
            }
        }
    }

    private var pasteGeneration: UUID?

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, UIKeyCommand.inputLeftArrow,
         UIKeyCommand.inputRightArrow, UIKeyCommand.inputEscape, "\t"].flatMap { input in
            [UIKeyModifierFlags(), .shift].map { flags in
                UIKeyCommand(input: input, modifierFlags: flags, action: #selector(specialKey))
            }
        }
    }

    @objc private func specialKey(_ command: UIKeyCommand) {
        let modifiers: JSON = command.modifierFlags.contains(.shift) ? 8 : 0
        switch command.input {
        case UIKeyCommand.inputUpArrow: key("ArrowUp", 38, modifiers: modifiers)
        case UIKeyCommand.inputDownArrow: key("ArrowDown", 40, modifiers: modifiers)
        case UIKeyCommand.inputLeftArrow: key("ArrowLeft", 37, modifiers: modifiers)
        case UIKeyCommand.inputRightArrow: key("ArrowRight", 39, modifiers: modifiers)
        case UIKeyCommand.inputEscape: key("Escape", 27, modifiers: modifiers)
        case "\t": key("Tab", 9, modifiers: modifiers)
        default: break
        }
    }

    private func key(_ name: String, _ number: Int, code: String? = nil, modifiers: JSON = 0) {
        guard interactive else { return }
        for action in ["down", "up"] {
            var input: JSON = ["type": "key", "action": .string(action), "key": .string(name),
                               "code": .string(code ?? name), "keyCode": .number(Double(number)), "modifiers": modifiers]
            if name == "Enter", action == "down" { input["text"] = "\r" }
            send?(input)
        }
    }

    private lazy var accessory: UIToolbar = {
        let bar = UIToolbar()
        let paste = UIPasteControl()
        paste.target = self
        bar.items = [
            UIBarButtonItem(title: "Esc", primaryAction: UIAction { [weak self] _ in self?.key("Escape", 27) }),
            UIBarButtonItem(title: "Tab", primaryAction: UIAction { [weak self] _ in self?.key("Tab", 9) }),
            UIBarButtonItem(customView: paste),
            .flexibleSpace(),
            UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.resignFirstResponder() })
        ]
        bar.sizeToFit()
        return bar
    }()

    override var inputAccessoryView: UIView? { accessory }
}
