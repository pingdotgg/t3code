import UIKit

final class SourceKeys: UIScrollView {
    private weak var editor: InlineSourceTextView?
    private let resume: UIButton
    private let tools: UIButton
    private let thread: UIButton
    private let shortcuts: [(WorkspaceAction, UIButton)]
    private let undo = UIButton()
    private let redo = UIButton()
    private let indent = UIButton()
    private let brackets = UIButton()
    private var pairs: [UIButton] = []
    let bottom: NSLayoutConstraint

    init(editor: InlineSourceTextView, container: UIView) {
        self.editor = editor
        let page = { [weak editor] in editor?.file }
        (tools, thread) = ThreadTools.keyboardButtons("file", page: page)
        shortcuts = [WorkspaceAction.terminal, .changes].map {
            ($0, ThreadTools.keyboardShortcut($0, prefix: "file", page: page))
        }
        var config = UIButton.Configuration.plain()
        config.imagePadding = 8
        resume = UIButton(configuration: config, primaryAction: editor.showKeyboard)
        let viewport: UIScrollView = editor.columns ?? editor
        bottom = viewport.bottomAnchor.constraint(equalTo: container.keyboardLayoutGuide.topAnchor)
        super.init(frame: .zero)
        isHidden = true
        backgroundColor = .appBackground
        showsHorizontalScrollIndicator = false
        delaysContentTouches = false
        contentInsetAdjustmentBehavior = .never
        translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(self)
        resume.isHidden = true
        resume.maximumContentSizeCategory = .extraExtraLarge
        resume.showsLargeContentViewer = true
        resume.addInteraction(UILargeContentViewerInteraction())
        resume.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(resume)

        let row = UIStackView()
        row.distribution = .fillEqually
        row.maximumContentSizeCategory = .large
        row.addInteraction(UILargeContentViewerInteraction())
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        func action(_ run: @escaping (InlineSourceTextView) -> Void) -> UIAction {
            UIAction { [weak editor] _ in
                guard let editor, editor.isEditable, editor.isFirstResponder else { return }
                editor.unmarkText()
                run(editor)
            }
        }
        func key(_ button: UIButton, _ label: String?, image: UIImage? = nil, title: String? = nil) {
            var config = UIButton.Configuration.plain()
            config.contentInsets = .zero
            config.image = image
            config.title = title
            button.configuration = config
            button.accessibilityLabel = label
            button.largeContentTitle = label
            button.showsLargeContentViewer = true
            button.tintColor = .label
            row.addArrangedSubview(button)
        }
        func symbol(_ label: String?, _ name: String, button: UIButton = UIButton(),
                    run: @escaping (InlineSourceTextView) -> Void) {
            key(button, label, image: .workspaceIcon(name))
            button.addAction(action(run), for: .primaryActionTriggered)
        }
        row.addArrangedSubview(tools)
        row.addArrangedSubview(thread)
        for (_, button) in shortcuts { row.addArrangedSubview(button) }
        symbol(nil, "arrow.uturn.backward", button: undo) { $0.file?.undoEdit() }
        symbol(nil, "arrow.uturn.forward", button: redo) { $0.file?.redoEdit() }
        undo.accessibilityIdentifier = "file.undo"
        redo.accessibilityIdentifier = "file.redo"
        let indentAction = action { $0.indentSelection() }
        indentAction.title = String(localized: "Indent")
        indentAction.image = UIImage(systemName: "increase.indent")
        key(indent, indentAction.title, image: indentAction.image)
        indent.addAction(indentAction, for: .primaryActionTriggered)
        let choices = [(String(localized: "Parentheses"), "(", ")"),
                       (String(localized: "Square brackets"), "[", "]"),
                       (String(localized: "Braces"), "{", "}")]
        let names = ListFormatter.localizedString(byJoining: [indentAction.title] + choices.map { $0.0 })
        key(brackets, names, image: UIImage(systemName: "curlybraces"))
        var menu = [indentAction]
        for (label, open, close) in choices {
            let wrap = action { $0.wrapSelection(open, close) }
            wrap.title = "\(open)\(close)  \(label)"
            menu.append(wrap)
            let button = UIButton()
            key(button, label, title: open + close)
            button.addAction(wrap, for: .primaryActionTriggered)
            pairs.append(button)
        }
        brackets.menu = UIMenu(children: menu)
        brackets.showsMenuAsPrimaryAction = true
        symbol(String(localized: "Left"), "arrow.left") { $0.moveCaret(.left) }
        symbol(String(localized: "Right"), "arrow.right") { $0.moveCaret(.right) }
        symbol(String(localized: "Hide keyboard"), "keyboard.chevron.compact.down") { $0.resignFirstResponder() }

        let fill = row.widthAnchor.constraint(equalTo: frameLayoutGuide.widthAnchor)
        fill.priority = .defaultHigh
        NSLayoutConstraint.activate([
            topAnchor.constraint(equalTo: viewport.bottomAnchor),
            leadingAnchor.constraint(equalTo: viewport.leadingAnchor),
            trailingAnchor.constraint(equalTo: viewport.trailingAnchor),
            heightAnchor.constraint(equalToConstant: 44),
            resume.topAnchor.constraint(equalTo: topAnchor),
            resume.leadingAnchor.constraint(equalTo: leadingAnchor),
            resume.trailingAnchor.constraint(equalTo: trailingAnchor),
            resume.bottomAnchor.constraint(equalTo: bottomAnchor),
            row.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
            row.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor),
            row.heightAnchor.constraint(equalTo: frameLayoutGuide.heightAnchor),
            undo.widthAnchor.constraint(greaterThanOrEqualToConstant: 44),
            fill,
        ])
        for name in [UITextView.textDidBeginEditingNotification, UITextView.textDidEndEditingNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(update), name: name, object: editor)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func updateHistory(_ history: UndoManager?) {
        undo.isEnabled = history?.canUndo == true
        redo.isEnabled = history?.canRedo == true
        undo.accessibilityLabel = history?.undoMenuItemTitle ?? String(localized: "Undo")
        redo.accessibilityLabel = history?.redoMenuItemTitle ?? String(localized: "Redo")
        undo.largeContentTitle = undo.accessibilityLabel
        redo.largeContentTitle = redo.accessibilityLabel
    }

    private func fitKeys(width: CGFloat, file: SourceFileViewController?) {
        let nav = file?.navigationController as? ThreadTools
        let showTools = nav?.activeSource != nil
        let showThread = file?.threadPane != nil
        // Reserve Undo, the edit menu, both arrows and Hide. Fit Redo and
        // Indent before tool shortcuts. An outage must not move the edit keys.
        let free = Int(width / 44) - 5 - (showTools ? 1 : 0) - (showThread ? 1 : 0)
        if redo.isHidden != (free < 1) { redo.isHidden = free < 1 }
        if indent.isHidden != (free < 2) { indent.isHidden = free < 2 }
        var extra = free - 2
        for (tool, button) in shortcuts {
            let show = showTools && extra > 0
            if button.isHidden == show { button.isHidden = !show }
            let enabled = nav?.availableTools.contains(tool) == true
            if button.isEnabled != enabled { button.isEnabled = enabled }
            if show { extra -= 1 }
        }
        let grouped = extra < pairs.count - 1
        if tools.isHidden == showTools { tools.isHidden = !showTools }
        if thread.isHidden == showThread { thread.isHidden = !showThread }
        if brackets.isHidden == grouped { brackets.isHidden = !grouped }
        for pair in pairs where pair.isHidden != grouped { pair.isHidden = grouped }
    }

    @objc func update() {
        guard let container = superview, let editor else { return }
        let keyboard = container.keyboardLayoutGuide.layoutFrame
        // A reattached cover pane can follow the top of the keyboard even
        // while its guide reports no height. Focus owns the shortcut row.
        let typing = editor.isEditable && editor.isFirstResponder
        let otherKeyboard = keyboard.minY < container.safeAreaLayoutGuide.layoutFrame.maxY - 1
        let canResume = editor.isEditable && !typing && !otherKeyboard
        // Settle the stack before the keyboard animates it onscreen. Otherwise
        // hidden keys slide through the buttons that replaced them.
        if editor.isEditable {
            UIView.performWithoutAnimation {
                fitKeys(width: editor.columns?.bounds.width ?? editor.bounds.width, file: editor.file)
                if typing && isHidden { layoutIfNeeded() }
            }
        }
        if isHidden == typing {
            isHidden = !typing
            editor.file?.visibleKeys = typing ? self : nil
        }
        if resume.isHidden == canResume { resume.isHidden = !canResume }
        let visible = typing || canResume
        var top = keyboard.minY - (visible ? 44 : 0)
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *), visible, window != nil {
            for region in container.reservedRegions(kind: .division) {
                let fold = region.frame
                if fold.width > fold.height, fold.minY < keyboard.minY, fold.maxY > top {
                    top = min(top, fold.minY - 44)
                }
            }
        }
        #endif
        let inset = top - keyboard.minY
        if bottom.constant != inset { bottom.constant = inset }
    }
}

extension InlineSourceTextView {
    fileprivate var file: SourceFileViewController? { delegate as? SourceFileViewController }

    var showKeyboard: UIAction {
        UIAction(title: String(localized: "Show keyboard"), image: UIImage(systemName: "keyboard")) { [weak self] _ in
            guard let self, isEditable else { return }
            stopScrollingAndZooming()
            guard becomeFirstResponder() else { return }
            revealSelectionOnLayout()
            scrollRangeToVisible(selectedRange)
        }
    }

    func insertBlock(_ source: String) {
        // A closing Markdown fence consumes the last newline. Keep the next
        // statement on its own line when inserting a block at a line boundary.
        let range = selectedRange
        guard range.length == 0 else { return insertCode(source) }
        let file = textStorage.mutableString
        var start = 0, end = 0, contentsEnd = 0
        file.getLineStart(&start, end: &end, contentsEnd: &contentsEnd, for: range)
        let before = range.location == start && source.last?.isNewline == false
        let after = range.location == contentsEnd && source.first?.isNewline == false
        guard contentsEnd > start, before || after else { return insertCode(source) }
        let separator: String
        if contentsEnd < end {
            separator = file.substring(with: NSRange(contentsEnd..<end))
        } else if start > 0 {
            var previousEnd = 0
            file.getLineStart(nil, end: nil, contentsEnd: &previousEnd, for: NSRange(location: start - 1, length: 1))
            separator = file.substring(with: NSRange(previousEnd..<start))
        } else {
            separator = "\n"
        }
        insertCode(before ? source + separator : separator + source)
    }

    func insertCode(_ value: String) {
        guard let selection = selectedTextRange else { return }
        replace(selection, withText: value)
    }

    func wrapSelection(_ opening: String, _ closing: String) {
        guard let selection = selectedTextRange, let body = text(in: selection) else { return }
        let range = selectedRange
        insertCode(opening + body + closing)
        selectedRange = NSRange(location: range.location + opening.utf16.count, length: range.length)
    }

    func moveCaret(_ direction: UITextLayoutDirection) {
        guard let selection = selectedTextRange else { return }
        let edge = direction == .left ? selection.start : selection.end
        let next = selection.isEmpty ? position(from: edge, in: direction, offset: 1) : edge
        guard let next else { return }
        selectedTextRange = textRange(from: next, to: next)
        scrollRangeToVisible(selectedRange)
    }

    func indentSelection() {
        let source = textStorage.string as NSString
        let sample = source.substring(to: min(4096, source.length))
        let first = sample.split(whereSeparator: \.isNewline).first { $0.first == "\t" || $0.first == " " }
        let indent: String
        if first?.first == "\t" { indent = "\t" }
        else if let first, !first.hasPrefix("    ") { indent = "  " }
        else { indent = "    " }
        guard selectedRange.length > 0 else { insertCode(indent); return }

        let range = source.lineRange(for: selectedRange)
        var block = ""
        var start = range.location
        while start < NSMaxRange(range) {
            let line = source.lineRange(for: NSRange(location: start, length: 0))
            block += indent + source.substring(with: line)
            start = NSMaxRange(line)
        }
        selectedRange = range
        insertCode(block)
        selectedRange = NSRange(location: range.location, length: block.utf16.count)
    }
}
