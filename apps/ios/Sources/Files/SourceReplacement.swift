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
    private let replace: (Bool) -> Void

    init(replace: @escaping (Bool) -> Void) {
        self.replace = replace
        super.init(frame: .zero)
        spacing = 8
        field.placeholder = String(localized: "Replacement")
        field.accessibilityLabel = field.placeholder
        field.borderStyle = .roundedRect
        field.clearButtonMode = .whileEditing
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .done
        field.setContentHuggingPriority(UILayoutPriority(249), for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        addArrangedSubview(field)
        single.addAction(UIAction { _ in replace(false) }, for: .touchUpInside)
        addArrangedSubview(single)
        all.setTitle(String(localized: "Replace All"), for: .normal)
        all.showsMenuAsPrimaryAction = true
        addArrangedSubview(all)
        for button in [single, all] {
            button.titleLabel?.numberOfLines = 2
            button.titleLabel?.lineBreakMode = .byWordWrapping
            button.titleLabel?.textAlignment = .center
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        }
        single.widthAnchor.constraint(equalTo: all.widthAnchor).isActive = true
        field.widthAnchor.constraint(greaterThanOrEqualTo: widthAnchor, multiplier: 1 / 3).isActive = true
    }

    required init(coder: NSCoder) { fatalError() }

    private var displayedCount = 0

    func enable(_ count: Int, showFirst: Bool) {
        single.setTitle(showFirst && count > 0 ? String(localized: "Show Match") : String(localized: "Replace"), for: .normal)
        single.isEnabled = count > 0 && field.markedTextRange == nil
        all.isEnabled = single.isEnabled
        guard count != displayedCount else { return }
        displayedCount = count
        let title = String(localized: "Replace All") + " (\(count.formatted()))"
        all.menu = UIMenu(children: [UIAction(title: title) { [weak self] _ in self?.replace(true) }])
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
