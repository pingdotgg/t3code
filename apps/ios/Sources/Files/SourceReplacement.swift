import UIKit

extension InlineSourceTextView {
    // UIKit selects the whole file on Undo. If Find has focus, that selection
    // is invisible and the next keystroke can replace the entire draft.
    func replaceDocument(with value: String, caret: Int) {
        guard let range = textRange(from: beginningOfDocument, to: endOfDocument) else { return }
        let original = searchSource
        let previous = selectedRange.location
        let undo = undoManager
        undo?.disableUndoRegistration()
        replace(range, withText: value)
        undo?.enableUndoRegistration()
        undo?.registerUndo(withTarget: self) { editor in
            guard editor.isEditable, editor.searchSource.utf8.elementsEqual(value.utf8) else { return }
            editor.replaceDocument(with: original, caret: previous)
        }
        selectedRange = NSRange(location: min(caret, textStorage.length), length: 0)
        scrollRangeToVisible(selectedRange)
        searchBar?.search(keepingPosition: true, from: selectedRange.location)
    }
}

final class SourceReplacement: UIStackView {
    let field = UITextField()
    private let single = UIButton(type: .system)
    private let all = UIButton(type: .system)
    private let replaceTitle = String(localized: "Replace")
    private let showTitle = String(localized: "Show Match")
    private let allTitle = String(localized: "Replace All")
    private(set) var minimumWidth: CGFloat = 0

    init(replace: @escaping () -> Void, replaceAll: @escaping () -> Void) {
        super.init(frame: .zero)
        spacing = 4
        field.placeholder = String(localized: "Replacement")
        field.accessibilityLabel = field.placeholder
        field.borderStyle = .roundedRect
        field.clearButtonMode = .whileEditing
        field.adjustsFontSizeToFitWidth = true
        field.minimumFontSize = 15
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .done
        field.setContentHuggingPriority(UILayoutPriority(249), for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        addArrangedSubview(field)
        single.addAction(UIAction { _ in replace() }, for: .touchUpInside)
        addArrangedSubview(single)
        all.setTitle(allTitle, for: .normal)
        all.addAction(UIAction { _ in replaceAll() }, for: .touchUpInside)
        addArrangedSubview(all)
        addInteraction(UILargeContentViewerInteraction())
        for button in [single, all] {
            button.showsLargeContentViewer = true
            button.titleLabel?.numberOfLines = 2
            button.titleLabel?.lineBreakMode = .byWordWrapping
            button.titleLabel?.textAlignment = .center
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        }
        // The border and native Clear button take about 42 points while editing.
        let fieldWidth: CGFloat = 124
        field.widthAnchor.constraint(greaterThanOrEqualToConstant: fieldWidth).isActive = true
        field.widthAnchor.constraint(greaterThanOrEqualTo: widthAnchor, multiplier: 0.4).isActive = true

        // Keep both actions still when Show Match appears. On the cover they can wrap to two lines.
        let font = all.titleLabel?.font ?? .systemFont(ofSize: 15)
        func width(_ text: String) -> CGFloat { ceil((text as NSString).size(withAttributes: [.font: font]).width) }
        let titles = [replaceTitle, showTitle, allTitle]
        let words = titles.flatMap { $0.split(separator: " ") }
        let widest = words.map { width(String($0)) }.max() ?? 0
        minimumWidth = fieldWidth + 2 * (spacing + max(44, widest))
        single.widthAnchor.constraint(equalTo: all.widthAnchor).isActive = true
        let preferred = single.widthAnchor.constraint(equalToConstant: titles.map(width).max() ?? 44)
        preferred.priority = .defaultHigh + 1
        preferred.isActive = true
    }

    required init(coder: NSCoder) { fatalError() }

    func enable(_ count: Int, showFirst: Bool) {
        single.setTitle(showFirst && count > 0 ? showTitle : replaceTitle, for: .normal)
        single.isEnabled = count > 0 && field.markedTextRange == nil
        all.isEnabled = single.isEnabled
    }

    // Menu titles can truncate the change. Keep the full, quoted values in the file pane.
    func confirm(in owner: SourceFileViewController, query: TimelineQuery, count: Int, apply: @escaping (String) -> Void) {
        guard let navigation = owner.navigationController, navigation.topViewController === owner else { return }
        let value = field.text ?? ""
        let action = value.isEmpty ? String(localized: "Delete") : allTitle
        let page = SettingsList(style: .plain)
        page.title = owner.title
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Cancel")) {
            [weak page] _ in
            guard let page, page.navigationController?.topViewController === page else { return }
            page.navigationController?.popViewController(animated: true)
        })
        let method = query.matchEnd ? String(localized: "Whole Words")
            : query.matchStart ? String(localized: "Starts With") : String(localized: "Contains")
        let matchCase = query.options.contains(.caseInsensitive) ? String(localized: "Off") : String(localized: "On")
        let find = String(localized: "Find") + " · " + method + " · " + String(localized: "Match Case") + " (\(matchCase))"
        page.sections = [.init(nil, [
            .init(find, detail: query.text.debugDescription),
            .init(String(localized: "Replacement"), detail: value.debugDescription),
            .init("\(action) (\(count.formatted()))", detail: owner.destination,
                  color: value.isEmpty ? .systemRed : .systemBlue) {
                [weak page, weak owner] in
                guard let page, let owner, let navigation = page.navigationController,
                      navigation.topViewController === page, page.viewIfLoaded?.window != nil else { return }
                navigation.popViewController(animated: false)
                guard navigation.topViewController === owner else { return }
                apply(value)
            }
        ])]
        navigation.pushViewController(page, animated: true)
    }
}

extension TimelineQuery {
    // Use the exact Find rules. Make one edit for Undo and bound the result
    // while building it, even if a long paste matches every character.
    @concurrent func replacingAll(in source: String, with replacement: String, current: NSRange) async
        -> (text: String, position: Int)? {
        let original = source as NSString
        var result = ""
        var offset = 0
        var position = 0
        let bytes = replacement.utf8.count
        var fits = true
        visit(in: source) { range in
            result += original.substring(with: NSRange(offset..<range.location))
            if range == current { position = result.utf16.count }
            guard result.utf8.count + bytes <= FileEdits.maximumBytes else {
                fits = false
                return false
            }
            result += replacement
            offset = NSMaxRange(range)
            return true
        }
        guard fits, !Task.isCancelled else { return nil }
        result += original.substring(from: offset)
        return result.utf8.count <= FileEdits.maximumBytes ? (result, position) : nil
    }
}
