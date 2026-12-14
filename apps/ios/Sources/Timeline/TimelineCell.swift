import AVFoundation
import UIKit

final class AttachmentButton: UIButton {
    private var preview: UIImageView?

    func show(_ image: UIImage, movie: Bool) {
        configuration = .plain()
        let view = UIImageView(image: image)
        view.clipsToBounds = true
        view.layer.cornerRadius = 12
        view.layer.cornerCurve = .continuous
        addSubview(view)
        if movie {
            let symbol = UIImage.SymbolConfiguration(pointSize: 38, weight: .medium)
                .applying(UIImage.SymbolConfiguration(paletteColors: [.white, .black.withAlphaComponent(0.75)]))
            let play = UIImageView(image: UIImage(systemName: "play.circle.fill", withConfiguration: symbol))
            play.center = CGPoint(x: view.bounds.midX, y: view.bounds.midY)
            play.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin, .flexibleTopMargin, .flexibleBottomMargin]
            view.addSubview(play)
        }
        preview = view
        setNeedsLayout()
    }

    override var isHighlighted: Bool {
        didSet { preview?.alpha = isHighlighted ? 0.7 : 1 }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let preview, let size = preview.image?.size, bounds.height > 8 else { return }
        preview.frame = AVMakeRect(aspectRatio: size, insideRect: bounds.insetBy(dx: 0, dy: 4))
    }
}

private final class TimelineHeaderButton: UIButton {
    weak var cell: TimelineCell?

    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        guard let cell, let list = cell.superview as? UICollectionView else { return }
        cell.onRead?()
        list.scrollRectToVisible(convert(bounds, to: list), animated: false)
    }
}

final class TimelineCell: UICollectionViewCell, UITextViewDelegate {
    var activate: (() -> Void)?
    var openSender: (() -> Void)?
    var openReference: ((SentReference) -> Void)?
    var fileMenu: ((URL) -> UIMenu?)?
    var openURL: ((URL) -> Void)?
    var onRead: (() -> Void)? { didSet { body.accessibilityBeginReading = onRead } }
    var quote: ((String) -> Void)?
    var cite: ((TimelineItem, String, NSRange) -> Void)?
    var openAttachment: ((JSON, [JSON]) -> Void)?
    var thumbnail: ((JSON) async -> UIImage?)?
    var workspaceThumbnail: ((URL) async -> UIImage?)?

    private let bubble = UIView()
    private let headerButton = TimelineHeaderButton(type: .system)
    private let chevron = UIImageView()
    private var body = MarkdownTextView()
    private var recovery: UIButton?
    private var more: UIButton?
    private var steerLabel: UILabel?
    private var replyActions: ReplyActions?
    private weak var speech: ReadAloud?
    private var spokenWord: UIView?
    private var seek: UITapGestureRecognizer?
    private var userExpansion: Bool?
    private var files: [UIButton] = []
    private var outputView: UIView?
    private var outputHeight: CGFloat = 0
    private var downloads: [Task<Void, Never>] = []
    private var metrics = TimelineMetrics(width: 0, category: .large)
    private var header: TimelineRow.Header?
    private var item: TimelineItem?
    private var text: TimelineText?
    private var accessoryWindow: Range<CGFloat> = -.infinity ..< .infinity
    private var previewTop: CGFloat?
    private var highlight: TimelineMatch?
    private var originalMatches: [(NSRange, NSAttributedString)] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.clipsToBounds = true
        bubble.backgroundColor = .appBubble
        bubble.layer.cornerRadius = 20
        bubble.layer.cornerCurve = .continuous
        bubble.isUserInteractionEnabled = false
        contentView.addSubview(bubble)
        headerButton.cell = self
        headerButton.contentHorizontalAlignment = .leading
        headerButton.addAction(UIAction { [weak self] _ in
            if let button = self?.recovery { button.sendActions(for: .touchUpInside) }
            else { (self?.openSender ?? self?.activate)?() }
        }, for: .touchUpInside)
        contentView.addSubview(headerButton)
        chevron.contentMode = .scaleAspectFit
        chevron.tintColor = .secondaryLabel
        contentView.addSubview(chevron)
        configureBody()
    }

    private func configureBody() {
        body.delegate = self
        body.accessibilityOpenURL = { [weak self] in self?.follow($0) }
        body.accessibilityFileContext = { [weak self] target in
            guard let self, let date = item?.createdAt, let list = superview as? UICollectionView else { return nil }
            for case let other as TimelineCell in list.visibleCells where other !== self {
                if other.visibleFileLinks(in: list).contains(where: { WorkspaceLink($0) == target }) {
                    return date.formatted(date: .omitted, time: .standard)
                }
            }
            return nil
        }
        body.accessibilityBeginReading = onRead
        body.backgroundColor = .clear
        body.isEditable = false
        body.isSelectable = true
        body.textContainer.widthTracksTextView = false
        if body.textStorage.length == 0 { body.linkTextAttributes = [.foregroundColor: UIColor.appAccent] }
    }

    required init?(coder: NSCoder) { fatalError() }

    // UIKit keeps hidden cells in the collection. When the display changes,
    // it can draw their entire text into one bitmap. Keep the layout for reuse
    // but attach the text view only while the row is on screen.
    func setDisplayed(_ displayed: Bool) {
        if displayed {
            contentView.insertSubview(body, aboveSubview: bubble)
        } else {
            body.removeFromSuperview()
            showOutput(nil)
        }
    }

    func showOutput(_ output: InlineOutput?) {
        let view = output?.view
        let height = output?.height ?? 0
        guard view !== outputView || height != outputHeight else { return }
        outputHeight = height
        if view !== outputView {
            if outputView?.superview === contentView { outputView?.removeFromSuperview() }
            outputView = view
            if let view { contentView.addSubview(view) }
            if let button = files.first {
                button.accessibilityValue = view == nil ? String(localized: "Collapsed") : String(localized: "Expanded")
                button.configuration?.image = UIImage(systemName: view == nil ? "doc.richtext" : "chevron.up")
            }
        }
        setNeedsLayout()
    }

    func hitsOutput(at point: CGPoint, in collection: UICollectionView) -> Bool {
        guard let outputView else { return false }
        return outputView.bounds.contains(outputView.convert(point, from: collection))
    }

    func showRecovery(_ action: UIAction?) {
        guard action != nil || recovery != nil else { return }
        if let action {
            let button = recovery ?? UIButton(type: .system)
            if recovery == nil {
                button.titleLabel?.font = .preferredFont(forTextStyle: .subheadline)
                button.titleLabel?.adjustsFontForContentSizeCategory = true
                button.titleLabel?.lineBreakMode = .byTruncatingTail
                contentView.addSubview(button)
                recovery = button
                setNeedsLayout()
            }
            headerButton.accessibilityTraits = .staticText
            button.setTitle(action.title, for: .normal)
            button.addAction(action, for: .touchUpInside)
        } else {
            recovery?.removeFromSuperview()
            recovery = nil
            if headerButton.isUserInteractionEnabled { headerButton.accessibilityTraits = .button }
            setNeedsLayout()
        }
    }

    func showActions(for reply: TimelineItem?, make: (TimelineItem) -> [UIAction]) {
        guard replyActions?.revision != reply?.revision else { return }
        if let reply {
            let bar = replyActions ?? ReplyActions()
            if replyActions == nil {
                replyActions = bar
                contentView.addSubview(bar)
            }
            bar.show(reply, actions: make(reply))
        } else {
            replyActions?.clear()
        }
        setNeedsLayout()
    }

    func clearActions() {
        replyActions?.clear()
    }

    func hitsActions(at point: CGPoint, in collection: UICollectionView) -> Bool {
        guard let replyActions, !replyActions.isHidden else { return false }
        return replyActions.bounds.contains(replyActions.convert(point, from: collection))
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        showRecovery(nil)
        clearActions()
        showSpeech(nil)
        showOutput(nil)
        showMatch(nil)
        body.selectedRange = NSRange(location: 0, length: 0)
        if text?.hasAccessories == true {
            body.updateAccessories([:])
            setNeedsLayout()
        }
        if !files.isEmpty {
            updateFiles([])
            item = nil
        }
    }

    func configure(header: TimelineRow.Header?, item: TimelineItem?, text: TimelineText?, metrics: TimelineMetrics,
                   waitForFormatting: Bool, userExpansion: Bool?) {
        guard self.item !== item || self.text !== text || self.metrics != metrics || self.header != header || self.userExpansion != userExpansion else { return }
        let fontChanged = self.metrics.category != metrics.category || self.metrics.sizes != metrics.sizes
        let previewsChanged = self.metrics.previews != metrics.previews
        self.metrics = metrics
        if self.userExpansion != userExpansion {
            self.userExpansion = userExpansion
            more?.removeFromSuperview()
            more = nil
            if let expanded = userExpansion {
                let button = UIButton(type: .system)
                button.contentHorizontalAlignment = .trailing
                button.setTitle(expanded ? String(localized: "Show less") : String(localized: "Show full message"), for: .normal)
                button.addAction(UIAction { [weak self] _ in self?.activate?() }, for: .touchUpInside)
                contentView.addSubview(button)
                more = button
            }
        }
        if self.header != header || fontChanged {
            self.header = header
            if let header {
                var config = UIButton.Configuration.plain()
                config.contentInsets = .init(top: 0, leading: 0, bottom: 0, trailing: header.disclosure == nil ? 0 : 22)
                config.image = UIImage.workspaceIcon(header.failed ? "exclamationmark.circle" : header.icon)
                config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(textStyle: .footnote)
                config.imageReservation = 22
                config.imagePadding = 6
                config.titleLineBreakMode = header.disclosure != nil || header.title.contains("/") ? .byTruncatingMiddle : .byTruncatingTail
                config.attributedTitle = AttributedString(header.title, attributes: AttributeContainer().font(metrics.headerFont))
                config.baseForegroundColor = header.failed ? .deletionInk : header.action ? .appAccent : header.active ? .label : .secondaryLabel
                headerButton.contentHorizontalAlignment = item?.kind == .user ? .trailing : .leading
                headerButton.configuration = config
                let labelOnly = !header.enabled && !header.action
                headerButton.isEnabled = header.enabled || labelOnly
                headerButton.isUserInteractionEnabled = !labelOnly
                headerButton.accessibilityTraits = labelOnly ? .staticText : .button
                headerButton.accessibilityLabel = header.checkpointTime.map {
                    header.title + ", " + $0.formatted(date: .omitted, time: .shortened)
                } ?? header.title
                headerButton.accessibilityValue = switch header.disclosure {
                case .expanded: String(localized: "Expanded")
                case .collapsed: String(localized: "Collapsed")
                case .details, nil: nil
                }
                chevron.image = header.disclosure.flatMap { UIImage(systemName: $0.rawValue) }
            }
        }
        headerButton.isHidden = header == nil
        chevron.isHidden = header?.disclosure == nil
        if self.item !== item || fontChanged || item == nil { showSteer(for: item) }
        if previewsChanged || self.item?.attachments != item?.attachments { updateFiles(item?.attachments ?? []) }
        if self.text?.string !== text?.string || (text == nil && (self.item !== item || fontChanged)) {
            showMatch(nil)
            let selection = self.item?.id == item?.id && previewTop == nil ? body.selectedRange : NSRange(location: 0, length: 0)
            previewTop = nil
            if let text, let old = self.text, let length = text.unchangedLength(since: old),
               body.textStorage.length >= length {
                let removed = NSRange(location: length, length: body.textStorage.length - length)
                let added = NSRange(location: length, length: text.string.length - length)
                body.textStorage.replaceCharacters(in: removed, with: text.string.attributedSubstring(from: added))
            } else if let text, selection.length == 0, !body.isFirstResponder, let layout = text.takeLayout() {
                let displayed = body.superview != nil
                body.removeFromSuperview()
                body = MarkdownTextView(layout: layout, height: text.size.height)
                configureBody()
                if displayed { setDisplayed(true) }
            } else if let text {
                body.attributedText = text.string
            } else if item?.kind == .assistant, waitForFormatting || item?.isStreaming == true {
                // Wait for the first formatted chunk instead of flashing raw Markdown.
                body.text = ""
            } else {
                // During a fast fling, show a bounded preview until the worker catches up.
                body.text = item.map { String($0.text.prefix(384)) } ?? ""
                body.font = metrics.bodyFont
                body.textColor = .label
            }
            if selection.length > 0, NSMaxRange(selection) <= body.textStorage.length { body.selectedRange = selection }
        }
        if self.text?.hasAccessories == true, text?.hasAccessories != true { body.updateAccessories([:]) }
        accessoryWindow = -.infinity ..< .infinity
        self.item = item
        self.text = text
        body.isHidden = item?.text.isEmpty != false
        bubble.isHidden = item?.kind != .user
        setNeedsLayout()
    }

    private func showSteer(for item: TimelineItem?) {
        guard let item, let steer = item.steer else {
            steerLabel?.removeFromSuperview()
            steerLabel = nil
            return
        }
        let label = steerLabel ?? UILabel()
        if steerLabel == nil {
            label.textColor = .secondaryLabel
            label.adjustsFontSizeToFitWidth = true
            label.minimumScaleFactor = 0.8
            contentView.addSubview(label)
            steerLabel = label
        }
        let title = switch item.status {
        case "pending": String(localized: "Steer · waiting to be read")
        case "cancelled": String(localized: "Steer · delivery not confirmed")
        default: String(localized: "Steer")
        }
        label.accessibilityLabel = switch item.status {
        case "cached", "cancelled": title
        case "pending": String(localized: "Steer waiting for the agent to read it after the running command finishes")
        default: steer == .promoted ? String(localized: "Originally queued, then promoted to steer the active turn")
                                    : String(localized: "Steered the active turn")
        }
        label.font = metrics.sizes.font(.caption1, for: metrics.category)
        let arrow = NSTextAttachment()
        arrow.image = UIImage(systemName: "arrow.uturn.forward", withConfiguration: UIImage.SymbolConfiguration(font: label.font))?
            .withTintColor(.secondaryLabel, renderingMode: .alwaysOriginal)
        let caption = NSMutableAttributedString(attachment: arrow)
        caption.append(NSAttributedString(string: " " + title))
        label.attributedText = caption
    }

    // Advance in half-screen steps. Keep the next controls mounted so a
    // scroll or VoiceOver swipe can reach them without rebuilding each frame.
    func bufferAccessories(at offset: CGFloat, viewport: CGFloat) {
        guard viewport > 0 else { return }
        let step = viewport / 2
        let top = floor(offset / step) * step
        let window = (top - viewport)..<(top + 2 * viewport)
        guard window != accessoryWindow else { return }
        accessoryWindow = window
        setNeedsLayout()
    }

    // An evicted reply can span many screens. Approximate the visible part
    // from the old height while the worker restores formatted text. Slice
    // bytes so a jump near the end need not walk all the preceding characters.
    func preview(at offset: CGFloat, height: CGFloat, viewport: CGFloat) {
        guard text == nil, let item else { return }
        let step = max(metrics.line * 6, viewport / 4)
        let top = floor(max(0, min(offset, height - 1)) / step) * step
        guard top != previewTop else { return }
        previewTop = top
        let bytes = item.text.utf8
        let density = CGFloat(bytes.count) / height
        let limit = min(8192, max(384, Int(density * viewport * 2)))
        var start = bytes.index(bytes.startIndex, offsetBy: Int(density * top))
        var end = bytes.index(start, offsetBy: limit, limitedBy: bytes.endIndex) ?? bytes.endIndex
        while start > bytes.startIndex, bytes[start] & 0xc0 == 0x80 { bytes.formIndex(before: &start) }
        while end < bytes.endIndex, bytes[end] & 0xc0 == 0x80 { bytes.formIndex(after: &end) }
        body.text = String(decoding: bytes[start..<end], as: UTF8.self)
        setNeedsLayout()
    }

    func selectMessage() {
        body.becomeFirstResponder()
        body.selectAll(nil)
    }

    func wordStart(at point: CGPoint, in view: UIView) -> Int? {
        let local = body.convert(point, from: view)
        guard text != nil, body.bounds.contains(local), let character = body.characterRange(at: local) else { return nil }
        let start = body.tokenizer.rangeEnclosingPosition(character.start, with: .word, inDirection: .storage(.forward))?.start
        let offset = body.offset(from: body.beginningOfDocument, to: start ?? character.start)
        guard offset < body.textStorage.length else { return nil }
        let attributes = body.textStorage.attributes(at: offset, effectiveRange: nil)
        guard attributes[.link] == nil, attributes[.textItemTag] == nil, attributes[.chatAccessory] == nil else { return nil }
        if attributes[.chatCodeSurface] != nil, !(speech?.content.includes(offset) ?? !ReadAloudPreferences.skipCode) { return nil }
        return offset
    }

    @objc private func readFromTap(_ tap: UITapGestureRecognizer) {
        guard body.selectedRange.length == 0, let start = wordStart(at: tap.location(in: body), in: body) else { return }
        speech?.play(from: start)
    }

    // Draw over the word without invalidating the reply's TextKit layout.
    func showSpeech(_ player: ReadAloud?) {
        // Narrow tables can repeat their headers. Never apply offsets from a
        // different rendering, and only compare the strings when binding.
        guard let player, let text, text.revision == item?.revision, player.content.matches(text.string.string) else {
            if let seek { seek.view?.removeGestureRecognizer(seek) }
            speech = nil
            seek = nil
            spokenWord?.removeFromSuperview()
            spokenWord = nil
            return
        }
        speech = player
        if seek?.view !== body {
            let tap = UITapGestureRecognizer(target: self, action: #selector(readFromTap))
            tap.cancelsTouchesInView = false
            body.addGestureRecognizer(tap)
            seek = tap
        }
        updateSpokenWord()
    }

    func updateSpokenWord() {
        guard let word = speech?.word, NSMaxRange(word) <= body.textStorage.length else {
            spokenWord?.isHidden = true
            return
        }
        let marker = spokenWord ?? UIView()
        if marker.superview !== body {
            marker.isUserInteractionEnabled = false
            marker.backgroundColor = UIColor.systemBlue.withAlphaComponent(0.38)
            marker.layer.cornerRadius = 4
            body.addSubview(marker)
            spokenWord = marker
        }
        let glyphs = body.layoutManager.glyphRange(forCharacterRange: word, actualCharacterRange: nil)
        marker.frame = body.layoutManager.boundingRect(forGlyphRange: glyphs, in: body.textContainer).insetBy(dx: -2, dy: 0)
        marker.isHidden = false
    }

    var spokenRect: CGRect? {
        guard let spokenWord, !spokenWord.isHidden else { return nil }
        return convert(spokenWord.bounds, from: spokenWord)
    }

    func showMatch(_ match: TimelineMatch?) {
        guard highlight != match else { return }
        if highlight != nil {
            for (range, original) in originalMatches.reversed() {
                body.textStorage.replaceCharacters(in: range, with: original)
            }
            self.highlight = nil
            originalMatches.removeAll(keepingCapacity: true)
        }
        guard text != nil, let match, NSMaxRange(match.range) <= body.textStorage.length else { return }
        highlight = match
        for range in [match.range] + match.related where range.length > 0 && NSMaxRange(range) <= body.textStorage.length {
            originalMatches.append((range, body.textStorage.attributedSubstring(from: range)))
            body.textStorage.addAttributes([.backgroundColor: UIColor.systemYellow, .foregroundColor: UIColor.black], range: range)
        }
    }

    var matchTop: CGFloat? {
        guard let highlight else { return nil }
        layoutIfNeeded()
        let manager = body.layoutManager
        let glyph = manager.glyphIndexForCharacter(at: highlight.range.location)
        return body.frame.minY + manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY
    }

    struct ReadingLine: Codable, Equatable {
        let character: Int
        let offset: CGFloat
    }

    // Look up a glyph only when saving a position or changing width. A fraction
    // of the message height drifts when prose wraps but code keeps its lines.
    func readingLine(at offset: CGFloat, keeping character: Int?) -> ReadingLine? {
        layoutIfNeeded()
        guard text != nil, !body.isHidden, offset >= body.frame.minY, offset < body.frame.maxY else { return nil }
        let y = offset - body.frame.minY + body.bounds.minY
        let manager = body.layoutManager
        let glyphs = manager.glyphRange(forBoundingRect: CGRect(x: 0, y: y, width: body.bounds.width, height: 1),
                                        in: body.textContainer)
        guard glyphs.length > 0 else { return nil }
        let top = manager.lineFragmentRect(forGlyphAt: glyphs.location, effectiveRange: nil).minY
        let range = manager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        let start = character.flatMap { range.contains($0) ? $0 : nil } ?? range.location
        return ReadingLine(character: start, offset: y - top)
    }

    var overflowHeight: CGFloat {
        userExpansion == false ? 0 : max(0, ceil(body.contentSize.height - body.bounds.height))
    }

    func offset(for line: ReadingLine) -> CGFloat? {
        guard !body.isHidden, (0..<body.textStorage.length).contains(line.character) else { return nil }
        layoutIfNeeded()
        body.layoutIfNeeded()
        let manager = body.layoutManager
        let glyph = manager.glyphIndexForCharacter(at: line.character)
        let top = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY
        return body.frame.minY - body.bounds.minY + top + line.offset
    }

    private func updateFiles(_ attachments: [JSON]) {
        showOutput(nil)
        downloads.forEach { $0.cancel() }
        downloads.removeAll()
        files.forEach { $0.removeFromSuperview() }
        files = attachments.map { file in
            let movie = AttachmentPreview.isMovie(file)
            var config = UIButton.Configuration.plain()
            config.title = file["name"].string ?? String(localized: "Attachment")
            let symbol: String
            if movie { symbol = "play.rectangle" }
            else if file["type"].string == "image" { symbol = "photo" }
            else { symbol = file["mimeType"].string == "text/html" ? "doc.richtext" : "doc" }
            config.image = UIImage(systemName: symbol)
            config.imagePadding = 8
            config.contentInsets = .zero
            config.titleLineBreakMode = .byTruncatingMiddle
            let button = AttachmentButton(configuration: config)
            button.addAction(UIAction { [weak self] _ in self?.openAttachment?(file, attachments) }, for: .touchUpInside)
            button.contentHorizontalAlignment = .leading
            button.accessibilityLabel = config.title
            if movie { button.accessibilityHint = String(localized: "Play preview") }
            if metrics.attachmentHeight(file) > metrics.actionHeight, let thumbnail {
                downloads.append(Task { [weak button] in
                    guard let image = await thumbnail(file), !Task.isCancelled, let button else { return }
                    button.show(image, movie: movie)
                })
            }
            contentView.addSubview(button)
            return button
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let left = floor((contentView.bounds.width - metrics.width) / 2)
        let right = left + metrics.width
        let headerHeight = header == nil ? 0 : metrics.actionHeight
        let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
        let space = recovery.map { min(metrics.width * 0.52, max(44, $0.intrinsicContentSize.width + 12)) } ?? 0
        headerButton.frame = CGRect(x: rtl ? left + space : left, y: 0, width: metrics.width - space, height: headerHeight)
        recovery?.frame = CGRect(x: rtl ? left : right - space, y: 0, width: space, height: headerHeight)
        let arrowX = rtl ? left + 3 : right - 14
        chevron.frame = CGRect(x: arrowX, y: 0, width: 11, height: headerHeight)
        guard let item else { return }
        let user = item.kind == .user
        let maxWidth = metrics.textWidth(user: user)
        let singleLine = (text?.size.height ?? .infinity) <= metrics.line * 1.5
        let width = user && files.isEmpty && singleLine ? min(maxWidth, text?.size.width ?? maxWidth) : maxWidth
        let inset = TimelineMetrics.bubbleInset
        let x = user ? (rtl ? left + inset : right - width - inset) : left
        let y = headerHeight + (user ? 19 : 10)
        let attachments = item.attachments.reduce(CGFloat.zero) { $0 + metrics.attachmentHeight($1) }
        let footer = more == nil ? 0 : metrics.actionHeight
        let actions = replyActions?.revision == nil ? 0 : metrics.actionHeight
        let rowHeight = contentView.bounds.height - (steerLabel == nil ? 0 : metrics.line)
        steerLabel?.textAlignment = rtl ? .left : .right
        steerLabel?.frame = CGRect(x: left, y: max(headerHeight, rowHeight - 5), width: metrics.width, height: metrics.line)
        let height = max(0, rowHeight - y - (user ? 19 : 10) - attachments - footer - outputHeight - actions)
        bubble.frame = CGRect(x: x - inset, y: headerHeight + 9, width: width + 2 * inset,
                              height: max(0, rowHeight - headerHeight - 18))
        let start = min(previewTop ?? 0, height)
        let frame = CGRect(x: x, y: y + start, width: width, height: height - start)
        if body.textContainer.size.width != width {
            // During a split transition UIKit can keep the old line breaks until
            // the animation ends, even after it clips the view to the new width.
            UIView.performWithoutAnimation {
                body.textContainer.size.width = width
                body.frame = frame
                body.layoutIfNeeded()
            }
        } else {
            body.frame = frame
        }
        if speech != nil { updateSpokenWord() }
        if let text, text.hasAccessories {
            let lines = text.accessories(from: max(0, accessoryWindow.lowerBound - frame.minY),
                                         to: min(frame.height, accessoryWindow.upperBound - frame.minY))
            body.updateAccessories(lines, replyTime: replyActions?.timestamp, thumbnail: workspaceThumbnail, open: openURL)
            body.layoutAccessories(lines, in: contentView)
        }
        more?.frame = CGRect(x: x, y: y + height, width: width, height: footer)
        var next = y + height + footer
        for (button, file) in zip(files, item.attachments) {
            let fileHeight = metrics.attachmentHeight(file)
            button.frame = CGRect(x: x, y: next, width: width, height: fileHeight)
            next += fileHeight
        }
        outputView?.frame = CGRect(x: x, y: next, width: width, height: outputHeight)
        replyActions?.isHidden = actions == 0 || text == nil
        replyActions?.frame = CGRect(x: left - 10, y: next + outputHeight, width: metrics.width + 20, height: actions)
    }

    private func reference(_ url: URL) -> SentReference? {
        guard let text, text.revision == item?.revision, body.window != nil else { return nil }
        return text.references?[url]
    }

    private func follow(_ url: URL) {
        guard url.scheme == SentReference.scheme else { openURL?(url); return }
        if let reference = reference(url) { openReference?(reference) }
    }

    private func menu(for url: URL) -> UIMenu? {
        guard url.scheme == SentReference.scheme else { return fileMenu?(url) }
        guard let reference = reference(url) else { return UIMenu(children: []) }
        let title = reference.citation == nil ? String(localized: "Details") : String(localized: "Open quote")
        let copyTitle = reference.citation == nil ? String(localized: "Copy") : String(localized: "Copy quote")
        let inspect = UIAction(title: title, image: UIImage(systemName: "info.circle")) { [weak self] _ in
            self?.follow(url)
        }
        let copy = UIAction(title: copyTitle, image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
            if let current = self?.reference(url) { UIPasteboard.general.string = current.citation?.text ?? current.label }
        }
        return UIMenu(title: reference.label, children: [inspect, copy])
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        if case .tag(let command) = textItem.content {
            return body.commandAction(command, at: textItem.range.location)
        }
        guard case .link(let url) = textItem.content else { return defaultAction }
        if url.scheme == SentReference.scheme { return UIAction { [weak self] _ in self?.follow(url) } }
        guard let openURL else { return defaultAction }
        return UIAction { _ in openURL(url) }
    }

    func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem,
                  defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
        if case .link(let url) = textItem.content, let menu = menu(for: url) { return .init(menu: menu) }
        return .init(menu: defaultMenu)
    }

    func fileMenu(at point: CGPoint, in collection: UICollectionView) -> UIMenu? {
        link(at: point, in: collection).flatMap(menu(for:))
    }

    func hitsReply(at point: CGPoint, in collection: UICollectionView) -> Bool {
        item?.kind == .assistant && !body.isHidden && body.bounds.contains(body.convert(point, from: collection))
    }

    func visibleFileLinks(in list: UICollectionView) -> [URL] {
        guard item?.kind == .assistant, !body.isHidden else { return [] }
        let page = list.bounds.inset(by: list.adjustedContentInset)
        let visible = body.convert(page, from: list).intersection(body.bounds)
        guard !visible.isEmpty else { return [] }
        let glyphs = body.layoutManager.glyphRange(forBoundingRect: visible, in: body.textContainer)
        let range = body.layoutManager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        var links: [URL] = []
        body.textStorage.enumerateAttribute(.link, in: range) { value, _, _ in
            guard let url = value as? URL, url.host?.isEmpty != false, url.scheme == "t3-file" || url.scheme == "file" else { return }
            links.append(url)
        }
        return links
    }

    func link(at point: CGPoint, in collection: UICollectionView) -> URL? {
        let local = body.convert(point, from: collection)
        guard !body.isHidden, body.bounds.contains(local), let character = body.characterRange(at: local) else { return nil }
        let index = body.offset(from: body.beginningOfDocument, to: character.start)
        guard index < body.textStorage.length else { return nil }
        return body.textStorage.attribute(.link, at: index, effectiveRange: nil) as? URL
    }

    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard range.length > 0, NSMaxRange(range) <= textView.textStorage.length else { return nil }
        var actions = suggestedActions
        if let cite, let item, item.kind == .assistant, item.raw["type"] == "assistant_message",
           !item.isStreaming, text?.revision == item.revision, range.length <= 8000 {
            let body = textView.textStorage.string
            let action = UIAction(title: String(localized: "Quote"), image: UIImage(systemName: "text.quote")) { [weak self] _ in
                guard self?.item === item else { return }
                cite(item, body, range)
            }
            actions.insert(action, at: min(1, actions.count))
        } else if let quote {
            let selection = textView.textStorage.attributedSubstring(from: range).string
            actions.append(UIAction(title: String(localized: "Quote"), image: UIImage(systemName: "text.quote")) { _ in quote(selection) })
        }
        let block = MarkdownCodeBlock(body.textStorage, at: range.location)
        if let block {
            actions.insert(UIAction(title: String(localized: "Copy code")) { _ in UIPasteboard.general.string = block.source }, at: 0)
            actions.append(UIAction(title: String(localized: "Copy as Markdown")) { _ in UIPasteboard.general.string = block.markdown })
        }
        if let code = block?.source ?? body.inlineCode(at: range.location),
           let insert = ChatController.terminalInsertion(from: self, code: code) {
            actions.insert(insert, at: 0)
        }
        return UIMenu(children: actions)
    }

    func hitsCodeAccessory(at point: CGPoint, in collection: UICollectionView) -> Bool {
        let hit = contentView.hitTest(contentView.convert(point, from: collection), with: nil)
        return body.codeAccessory(for: hit) != nil
    }

    func code(at point: CGPoint, in collection: UICollectionView) -> String? {
        let local = body.convert(point, from: collection)
        guard !body.isHidden, body.bounds.contains(local),
              let position = body.closestPosition(to: local) else { return nil }
        let index = body.offset(from: body.beginningOfDocument, to: position)
        if let block = MarkdownCodeBlock(body.textStorage, at: index) { return block.source }
        guard let character = body.characterRange(at: local) else { return nil }
        return body.inlineCode(at: body.offset(from: body.beginningOfDocument, to: character.start))
    }
}
