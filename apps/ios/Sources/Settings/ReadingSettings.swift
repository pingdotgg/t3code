import UIKit

// A render job keeps one snapshot, including while new settings arrive on the main thread.
struct ReadingSizes: Equatable, Sendable {
    static let didChange = Notification.Name("readingSizesChanged")
    static var current: Self { ReadingPreferences().sizes }
    static let standardText: CGFloat = 17

    var text = standardText
    var code: CGFloat?
    var assistiveReading = false

    @MainActor static var forTimeline: Self {
        var sizes = current
        sizes.assistiveReading = UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
        return sizes
    }

    // Each code line has its own Copy and Select Text actions.
    func minimumCodeLineHeight(for category: UIContentSizeCategory) -> CGFloat {
        assistiveReading || category.isAccessibilityCategory ? 44 : 0
    }

    fileprivate static let markdownScale: CGFloat = 0.88
}

extension ReadingSizes {
    func bodyFont(for category: UIContentSizeCategory) -> UIFont {
        font(.body, for: category)
    }

    func font(_ style: UIFont.TextStyle, for category: UIContentSizeCategory) -> UIFont {
        let traits = UITraitCollection(preferredContentSizeCategory: category)
        let font = UIFont.preferredFont(forTextStyle: style, compatibleWith: traits)
        return text == Self.standardText ? font : font.withSize(font.pointSize * text / Self.standardText)
    }

    func codeFont(for category: UIContentSizeCategory, base: CGFloat = 14, style: UIFont.TextStyle = .body) -> UIFont {
        let size = code ?? (base * text / Self.standardText)
        return UIFontMetrics(forTextStyle: style).scaledFont(
            for: .monospacedSystemFont(ofSize: size, weight: .regular),
            compatibleWith: UITraitCollection(preferredContentSizeCategory: category))
    }

    func markdownCodeFont(for category: UIContentSizeCategory, body: UIFont) -> UIFont {
        guard code == nil else { return codeFont(for: category) }
        return .monospacedSystemFont(ofSize: body.pointSize * Self.markdownScale, weight: .regular)
    }
}

struct ReadingPreferences: Equatable {
    static let didChange = Notification.Name("readingPreferencesChanged")
    static let wrappingChanged = Notification.Name("codeWrappingChanged")
    static let textRange: ClosedRange<CGFloat> = 11...22
    static let codeRange: ClosedRange<CGFloat> = 8...18
    static let terminalRange: ClosedRange<CGFloat> = 6...24
    static let terminalStep: CGFloat = 0.5

    var sizes: ReadingSizes
    var terminal: CGFloat?
    var wrapsCode: Bool

    @MainActor static var wrappingAction: UIAction {
        UIAction(title: String(localized: "Wrap code lines"), image: UIImage(systemName: "return"),
                 state: Self().wrapsCode ? .on : .off) { _ in
            update { $0.wrapsCode.toggle() }
        }
    }

    var terminalSize: CGFloat {
        let scaled = 13 * sizes.text / ReadingSizes.standardText
        return terminal ?? (scaled / Self.terminalStep).rounded() * Self.terminalStep
    }

    var suggestedCodeSize: CGFloat {
        min(Self.codeRange.upperBound, (sizes.text * ReadingSizes.markdownScale).rounded())
    }

    static func points(_ size: CGFloat) -> String {
        String(localized: "\(size.formatted()) pt")
    }

    init(defaults: UserDefaults = .standard) {
        func size(_ key: String, in range: ClosedRange<CGFloat>, step: CGFloat = 1) -> CGFloat? {
            guard let number = defaults.object(forKey: key) as? NSNumber, number.doubleValue.isFinite else { return nil }
            let value = CGFloat(number.doubleValue)
            return min(range.upperBound, max(range.lowerBound, (value / step).rounded() * step))
        }
        sizes = ReadingSizes(text: size("reading.textSize", in: Self.textRange) ?? ReadingSizes.standardText,
                             code: size("reading.codeSize", in: Self.codeRange))
        terminal = size("terminal.fontSize", in: Self.terminalRange, step: Self.terminalStep)
        wrapsCode = defaults.object(forKey: "reading.wrapCode") as? Bool ?? true
    }

    @MainActor static func update(in defaults: UserDefaults = .standard, _ change: (inout Self) -> Void) {
        let old = Self(defaults: defaults)
        var next = old
        change(&next)
        guard next != old else { return }
        if next.terminal != old.terminal {
            defaults.set(next.terminal.map { Double($0) }, forKey: "terminal.fontSize")
        }
        if next.wrapsCode != old.wrapsCode {
            defaults.set(next.wrapsCode, forKey: "reading.wrapCode")
            NotificationCenter.default.post(name: wrappingChanged, object: nil)
        }
        if next.sizes != old.sizes {
            defaults.set(Double(next.sizes.text), forKey: "reading.textSize")
            defaults.set(next.sizes.code.map { Double($0) }, forKey: "reading.codeSize")
            NotificationCenter.default.post(name: ReadingSizes.didChange, object: nil)
        }
        NotificationCenter.default.post(name: didChange, object: nil)
    }
}

final class ReadingSettingsViewController: SettingsList {
    private enum Sample: Int { case text = 1, code, terminal }

    private let additionalSections: @MainActor (ReadingSettingsViewController) -> [Section]
    private var preferences = ReadingPreferences()

    init(additionalSections: @escaping @MainActor (ReadingSettingsViewController) -> [Section] = { _ in [] }) {
        self.additionalSections = additionalSections
        super.init(style: .insetGrouped)
        title = String(localized: "Appearance")
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.rebuild() }
        NotificationCenter.default.addObserver(self, selector: #selector(preferencesChanged),
                                               name: ReadingPreferences.didChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(rebuild),
                                               name: AppAppearance.didChange, object: nil)
        rebuild()
    }

    private func theme() -> Section {
        let appearance = AppAppearance.current
        let modes = UIMenu(children: AppAppearance.Mode.allCases.map { mode in
            UIAction(title: mode.title, state: mode == appearance.mode ? .on : .off) { _ in
                AppAppearance.update { $0.mode = mode }
            }
        })
        func palette(_ title: String, dark: Bool) -> Row {
            let current = dark ? appearance.dark : appearance.light
            let choices = AppAppearance.Palette.allCases.map { value in
                let tint = UIColor(rgb: value.colors(dark: dark).accent)
                let sample = UIImage(systemName: "circle.fill")?.withTintColor(tint, renderingMode: .alwaysOriginal)
                return UIAction(title: value.title, image: sample, state: value == current ? .on : .off) { _ in
                    AppAppearance.update {
                        if dark { $0.dark = value } else { $0.light = value }
                    }
                }
            }
            return Row(title, accessory: .menu(current.title, UIMenu(children: choices)))
        }
        return Section(nil, [
            Row(String(localized: "Appearance"), accessory: .menu(appearance.mode.title, modes)),
            palette(String(localized: "Light theme"), dark: false),
            palette(String(localized: "Dark theme"), dark: true),
        ])
    }

    @objc func rebuild() {
        preferences = ReadingPreferences()
        if preferences.sizes.code == nil, initialSearchMatch == String(localized: "Code size") {
            initialSearchMatch = String(localized: "Code")
        }
        if preferences.terminal == nil, initialSearchMatch == String(localized: "Terminal text size") {
            initialSearchMatch = String(localized: "Terminal")
        }
        let follow = String(localized: "Follow text size")
        sections = [
            theme(),
            Section(String(localized: "Text"), [
                Row(String(localized: "The changes are ready for review.")),
                Row(String(localized: "Text size")),
            ], footer: String(localized: "Text and code also follow the system text size.")),
            Section(String(localized: "Code"), [
                Row("let count = 42"),
                Row(follow, accessory: .toggle(preferences.sizes.code == nil, { follows in
                    ReadingPreferences.update { $0.sizes.code = follows ? nil : $0.suggestedCodeSize }
                })),
            ] + (preferences.sizes.code == nil ? [] : [Row(String(localized: "Code size"))]) + [
                Row(String(localized: "Wrap code lines"), accessory: .toggle(preferences.wrapsCode, { wraps in
                    ReadingPreferences.update { $0.wrapsCode = wraps }
                })),
            ]),
            Section(String(localized: "Terminal"), [
                Row("$ git status"),
                Row(follow, accessory: .toggle(preferences.terminal == nil, { follows in
                    ReadingPreferences.update { $0.terminal = follows ? nil : $0.terminalSize }
                })),
            ] + (preferences.terminal == nil ? [] : [Row(String(localized: "Terminal text size"))])),
            Section(nil, [
                Row(String(localized: "Thread rows"), symbol: "list.bullet.rectangle", accessory: .disclosure) { [weak self] in
                    self?.navigationController?.pushViewController(ThreadRowsViewController(), animated: true)
                },
            ]),
        ] + additionalSections(self) + [
            Section(nil, [Row(String(localized: "Reset text sizes"), color: .systemBlue) {
                ReadingPreferences.update {
                    $0.sizes = ReadingSizes()
                    $0.terminal = nil
                }
            }]),
        ]
    }

    @objc private func preferencesChanged() {
        let next = ReadingPreferences()
        guard preferences.wrapsCode == next.wrapsCode,
              (preferences.sizes.code == nil) == (next.sizes.code == nil),
              (preferences.terminal == nil) == (next.terminal == nil) else {
            rebuild()
            return
        }
        preferences = next
        // Keep the active stepper in place while the user holds a button.
        for path in tableView.indexPathsForVisibleRows ?? [] {
            if let cell = tableView.cellForRow(at: path) { configure(cell, at: path) }
        }
        UIView.performWithoutAnimation { tableView.performBatchUpdates(nil) }
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: indexPath)
        configure(cell, at: indexPath)
        return cell
    }

    private func configure(_ cell: UITableViewCell, at path: IndexPath) {
        guard let sample = Sample(rawValue: path.section) else { return }
        let sizes = preferences.sizes
        if path.row == 0 {
            guard var content = cell.contentConfiguration as? UIListContentConfiguration else { return }
            let category = traitCollection.preferredContentSizeCategory
            content.textProperties.adjustsFontForContentSizeCategory = false
            switch sample {
            case .text:
                content.textProperties.font = sizes.bodyFont(for: category)
            case .code:
                let font = sizes.markdownCodeFont(for: category, body: sizes.bodyFont(for: category))
                content.textProperties.font = font
                content.attributedText = ChatCode.highlight(sections[path.section].rows[path.row].title, language: "swift", font: font)
            case .terminal:
                content.textProperties.font = .monospacedSystemFont(ofSize: preferences.terminalSize, weight: .regular)
            }
            cell.contentConfiguration = content
            return
        }
        let section = sections[path.section]
        let row = section.rows[path.row]
        if path.row == 1, let toggle = cell.accessoryView as? UISwitch, let title = section.title {
            toggle.accessibilityLabel = "\(title), \(row.title)"
        }
        guard case .none = row.accessory else { return }
        switch sample {
        case .text:
            stepper(cell, value: sizes.text, range: ReadingPreferences.textRange) { $0.sizes.text = $1 }
        case .code:
            guard let code = sizes.code else { return }
            stepper(cell, value: code, range: ReadingPreferences.codeRange) { $0.sizes.code = $1 }
        case .terminal:
            stepper(cell, value: preferences.terminalSize, range: ReadingPreferences.terminalRange,
                    step: ReadingPreferences.terminalStep) { $0.terminal = $1 }
        }
    }

    private func stepper(_ cell: UITableViewCell, value: CGFloat, range: ClosedRange<CGFloat>, step: CGFloat = 1,
                         change: @escaping (inout ReadingPreferences, CGFloat) -> Void) {
        guard var content = cell.contentConfiguration as? UIListContentConfiguration else { return }
        let stepper: UIStepper
        if let current = cell.accessoryView?.subviews.first as? UIStepper {
            stepper = current
        } else {
            stepper = UIStepper()
            stepper.minimumValue = Double(range.lowerBound)
            stepper.maximumValue = Double(range.upperBound)
            stepper.stepValue = Double(step)
            stepper.addAction(UIAction { action in
                guard let sender = action.sender as? UIStepper else { return }
                ReadingPreferences.update { change(&$0, CGFloat(sender.value)) }
            }, for: .valueChanged)
            // Retain native press-and-hold and VoiceOver while giving both halves a 44-point target.
            stepper.sizeToFit()
            let scale = max(1, 44 / stepper.bounds.height)
            stepper.transform = CGAffineTransform(scaleX: scale, y: scale)
            let holder = UIView(frame: CGRect(origin: .zero, size: stepper.frame.size))
            stepper.center = CGPoint(x: holder.bounds.midX, y: holder.bounds.midY)
            holder.addSubview(stepper)
            cell.accessoryView = holder
        }
        let label = ReadingPreferences.points(value)
        stepper.value = Double(value)
        stepper.accessibilityLabel = content.text
        stepper.accessibilityValue = label
        content.secondaryText = label
        cell.contentConfiguration = content
    }
}
