import UIKit

struct TerminalGrid: Equatable {
    let columns: Int
    let rows: Int

    func applying(to value: JSON) -> JSON {
        var result = value
        result["cols"] = .number(Double(columns))
        result["rows"] = .number(Double(rows))
        return result
    }
}

final class TerminalSurface: UIView, UIScrollViewDelegate, UIContextMenuInteractionDelegate {
    var onResize: ((TerminalGrid) -> Void)?
    var onInput: ((String, Bool) -> Void)?
    var onPaste: (() -> Void)?
    var onSelectText: ((String) -> Void)?
    var fileActions: ((String) -> [UIMenuElement])?
    var attachAction: ((String) -> UIAction?)?
    var isWritable = false {
        didSet {
            if !isWritable { keyboard.resignFirstResponder() }
        }
    }
    private(set) var grid: TerminalGrid?
    var keys: UIView { keyboard.keys }
    private var sharedGrid: [Int] = []
    private let viewport = VTTerminalViewport()
    let historyKey = UILabel()
    var visibleText: String { viewport.viewportText() ?? "" }
    var reportedDirectory: String? { viewport.reportedDirectory }
    var diagnosticText: String { viewport.viewportText(joinWrappedLines: true) ?? "" }
    var hasOutput: Bool { visibleText.contains { !$0.isWhitespace } }
    private let scroll = UIScrollView()
    private let keyboard = TerminalKeyboard()
    private var previousOffset: CGFloat = 0
    private var lastSize = CGSize.zero
    private var lastScale: CGFloat = 0
    var fontSize = ReadingPreferences().terminalSize {
        didSet { if oldValue != fontSize { resize() } }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        viewport.backgroundColor = .black
        viewport.clipsToBounds = true
        viewport.contentMode = .topLeft
        addSubview(viewport)
        viewport.onReply = { [weak self] in self?.onInput?($0, true) }
        historyKey.isHidden = true
        historyKey.text = String(localized: "History above line")
        historyKey.textColor = .ink(light: 0x005882, dark: 0x64d2ff)
        historyKey.textAlignment = .right
        historyKey.alpha = 0
        let divider = UIView(frame: CGRect(x: 0, y: 0, width: viewport.bounds.width, height: 1))
        divider.autoresizingMask = .flexibleWidth
        divider.backgroundColor = UIColor(rgb: 0x64d2ff)
        divider.isHidden = true
        divider.isUserInteractionEnabled = false
        viewport.addSubview(divider)
        viewport.onMarkerChange = { [weak historyKey] y in
            // Hiding the key must not resize the shared grid as the divider scrolls out.
            if divider.isHidden != (y == nil) {
                divider.isHidden = y == nil
                historyKey?.alpha = y == nil ? 0 : 1
            }
            if let y, divider.frame.minY != y - 1 { divider.frame.origin.y = y - 1 }
        }

        // Ghostty owns scrollback. Let UIKit produce drag and deceleration deltas over a fixed grid.
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.showsVerticalScrollIndicator = false
        scroll.scrollsToTop = false
        scroll.keyboardDismissMode = .interactive
        scroll.contentSize = CGSize(width: 1, height: 2_000_000)
        scroll.contentOffset.y = 1_000_000
        previousOffset = scroll.contentOffset.y
        scroll.delegate = self
        scroll.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(focus)))
        scroll.addInteraction(UIContextMenuInteraction(delegate: self))
        addSubview(scroll)

        keyboard.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        keyboard.onInput = { [weak self] in self?.send($0) }
        keyboard.onPaste = { [weak self] in self?.onPaste?() }
        addSubview(keyboard)
        isAccessibilityElement = true
        accessibilityLabel = String(localized: "Terminal output")
        accessibilityTraits = [.updatesFrequently]
    }

    required init?(coder: NSCoder) { nil }

    func fitKeys(for page: UIViewController) {
        keyboard.page = page
        keyboard.fitKeys()
    }

    override var accessibilityValue: String? {
        get { viewport.viewportText() }
        set {}
    }

    override func accessibilityActivate() -> Bool {
        focus()
        return isWritable
    }

    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        guard direction == .up || direction == .down, let grid else { return false }
        viewport.scroll(rows: (direction == .up ? -1 : 1) * max(1, grid.rows - 1))
        UIAccessibility.post(notification: .pageScrolled, argument: viewport.viewportText())
        return true
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        viewport.frame = bounds
        scroll.frame = bounds
        if bounds.size != lastSize || traitCollection.displayScale != lastScale {
            lastSize = bounds.size
            lastScale = traitCollection.displayScale
            resize()
        }
    }

    @objc func focus() {
        if isWritable { keyboard.becomeFirstResponder() }
    }

    func showPrompt() { viewport.scrollToBottom() }

    func send(_ text: String) {
        guard isWritable else { return }
        viewport.scrollToBottom()
        onInput?(text, false)
    }

    func reset(history: String, size: JSON? = nil) -> Bool {
        keyboard.reset()
        historyKey.isHidden = true
        viewport.reset()
        guard viewport.start() else { return false }
        viewport.applyTheme(foreground: "#F2F2F7", background: "#000000", config: "cursor-color = #64D2FF")
        if let size {
            sharedGrid = []
            updateSharedGrid(size)
        }
        resize()
        replay(history)
        if !history.isEmpty { historyKey.isHidden = !viewport.markCursorRow() }
        return true
    }

    func replay(_ history: String) {
        // Historical device queries were answered when they were first printed.
        let reply = viewport.onReply
        viewport.onReply = nil
        feed(history)
        viewport.onReply = reply
    }

    func feed(_ text: String) {
        if !text.isEmpty { viewport.feed(Data(text.utf8)) }
    }

    func updateSharedGrid(_ value: JSON) {
        guard let cols = value["cols"].int, let rows = value["rows"].int, sharedGrid != [cols, rows] else { return }
        sharedGrid = [cols, rows]
        resize()
    }

    private func resize() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let fit = viewport.resize(
            font: .monospacedSystemFont(ofSize: fontSize, weight: .regular),
            scale: max(1, traitCollection.displayScale), sharedGrid: sharedGrid
        )
        let next = TerminalGrid(columns: fit.cols, rows: fit.rows)
        if grid != next {
            grid = next
            onResize?(next)
        }
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard scrollView.isDragging || scrollView.isDecelerating || scrollView.isTracking else {
            previousOffset = scrollView.contentOffset.y
            return
        }
        let height = ceil(fontSize * 1.25)
        let rows = Int((scrollView.contentOffset.y - previousOffset) / height)
        guard rows != 0 else { return }
        previousOffset += CGFloat(rows) * height
        let point = scrollView.panGestureRecognizer.location(in: viewport)
        if let input = viewport.scrollInput(rows: rows, at: point), !scrollView.isDecelerating {
            send(input)
        }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { recenter() }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate: Bool) {
        if !willDecelerate { recenter() }
    }

    private func recenter() {
        previousOffset = 1_000_000
        scroll.contentOffset.y = previousOffset
    }

    func selectText() {
        guard let text = viewport.viewportText() else { return }
        keyboard.resignFirstResponder()
        onSelectText?(text)
    }

    func contextMenuInteraction(
        _ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint
    ) -> UIContextMenuConfiguration? {
        let text = visibleText
        let files = fileActions?(diagnosticText) ?? []
        let attach = attachAction?(text)
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            var actions = files
            if let attach { actions.append(attach) }
            actions += [
                UIAction(title: String(localized: "Select Text"), image: UIImage(systemName: "text.cursor")) { [weak self] _ in
                    self?.onSelectText?(text)
                },
                UIAction(title: String(localized: "Copy Screen"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = text
                },
            ]
            if self?.isWritable == true {
                actions.append(
                    UIAction(title: String(localized: "Paste"), image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                        self?.onPaste?()
                    })
            }
            return UIMenu(children: actions)
        }
    }
}
