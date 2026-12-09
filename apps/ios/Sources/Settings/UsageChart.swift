import UIKit

enum UsageProvider {
    static func name(_ id: String) -> String {
        switch id {
        case "codex": "Codex"
        case "claude", "claudeAgent": "Claude Code"
        case "grok": "Grok Build (legacy ACP)"
        case "cursor": "Grok Build"
        case "opencode": "OpenCode"
        case "antigravity": "Antigravity"
        case "pi": "Pi"
        case "muse": "Muse Code"
        case "kiro": "Kiro"
        case "fx": "fx"
        default: id
        }
    }

    static func color(_ id: String) -> UIColor {
        switch id {
        case "codex": .label
        case "claude", "claudeAgent": UIColor(red: 0.85, green: 0.47, blue: 0.34, alpha: 1)
        case "grok": .systemGray
        case "cursor": .systemYellow
        case "opencode": .systemCyan
        case "antigravity": .systemPurple
        case "pi": .systemMint
        case "muse": .systemBlue
        case "kiro": .systemIndigo
        case "fx": .systemGreen
        default: .systemPink
        }
    }
}

final class UsageChart: UIView {
    private var bars: [[(UIColor, Double)]] = []
    private(set) var peak = 0.0
    private(set) var selected: Int?
    var onSelection: ((_ index: Int?, _ finished: Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        contentMode = .redraw
        isAccessibilityElement = true
        accessibilityTraits = .adjustable
        let pan = UIPanGestureRecognizer(target: self, action: #selector(scrub(_:)))
        addGestureRecognizer(pan)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tap(_:))))
    }

    required init?(coder: NSCoder) { nil }

    func configure(_ usage: TokenUsage, periods: [UsageWindow.Period], metric: TokenUsage.Metric, selected: Int?) {
        let providers = usage.providers.keys.sorted()
        bars = periods.map { period in
            let values = usage.byProvider[period.key] ?? [:]
            return providers.compactMap { id in
                guard let total = values[id], metric.value(total) > 0 else { return nil }
                return (UsageProvider.color(id), metric.value(total))
            }
        }
        peak = usage.days.values.map(metric.value).max() ?? 0
        self.selected = selected
        setNeedsDisplay()
    }

    override func draw(_ rect: CGRect) {
        guard !bars.isEmpty, let context = UIGraphicsGetCurrentContext() else { return }
        let pixel = 1 / traitCollection.displayScale
        let step = bounds.width / CGFloat(bars.count)
        let width = min(38, max(pixel, step * 0.76))
        context.setFillColor(UIColor.separator.cgColor)
        for y in [bounds.minY, bounds.midY, bounds.maxY - pixel] {
            context.fill(CGRect(x: 0, y: y, width: bounds.width, height: pixel))
        }
        for (index, values) in bars.enumerated() {
            let center = (CGFloat(index) + 0.5) * step
            if selected == index {
                context.setFillColor(UIColor.tertiarySystemFill.cgColor)
                context.fill(CGRect(x: center - step / 2, y: 0, width: step, height: bounds.height))
                context.setFillColor(UIColor.label.cgColor)
                context.fill(CGRect(x: center - width / 2, y: bounds.maxY - 2, width: width, height: 2))
            }
            guard peak > 0 else { continue }
            context.setAlpha(selected == nil || selected == index ? 1 : 0.4)
            var bottom = bounds.maxY
            for (color, value) in values {
                let height = bounds.height * CGFloat(value / peak)
                context.setFillColor(color.cgColor)
                context.fill(CGRect(x: center - width / 2, y: bottom - height, width: width, height: height))
                bottom -= height
            }
            context.setAlpha(1)
        }
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
        let velocity = pan.velocity(in: self)
        return abs(velocity.x) > abs(velocity.y)
    }

    private func index(at gesture: UIGestureRecognizer) -> Int? {
        guard !bars.isEmpty, bounds.width > 0 else { return nil }
        let fraction = gesture.location(in: self).x / bounds.width
        return min(bars.count - 1, max(0, Int(fraction * CGFloat(bars.count))))
    }

    func selectPeriod(_ index: Int?, finished: Bool = true) {
        guard index != selected || finished else { return }
        selected = index
        setNeedsDisplay()
        onSelection?(index, finished)
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        let index = index(at: gesture)
        selectPeriod(selected == index ? nil : index)
    }

    @objc private func scrub(_ gesture: UIPanGestureRecognizer) {
        switch gesture.state {
        case .began, .changed: selectPeriod(index(at: gesture), finished: false)
        case .ended: selectPeriod(index(at: gesture))
        case .cancelled: selectPeriod(nil)
        default: break
        }
    }

    override func accessibilityIncrement() {
        guard !bars.isEmpty else { return }
        selectPeriod(min(bars.count - 1, (selected ?? -1) + 1))
    }

    override func accessibilityDecrement() {
        guard !bars.isEmpty else { return }
        let next = (selected ?? bars.count) - 1
        selectPeriod(next < 0 ? nil : next)
    }

    override func accessibilityActivate() -> Bool {
        guard !bars.isEmpty else { return false }
        selectPeriod(selected == nil ? bars.count - 1 : nil)
        return true
    }
}
