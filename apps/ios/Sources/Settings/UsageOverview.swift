import UIKit

final class UsageOverview: UIStackView {
    let metric = UISegmentedControl(items: [String(localized: "Cost"), String(localized: "Tokens"), String(localized: "Limits")])
    private static let ranges = [1, 7, 30, 90]
    let range = UISegmentedControl()
    var days: Int { Self.ranges[range.selectedSegmentIndex] }
    let filter = UIButton(type: .system)
    let chart = UsageChart()
    var onSelection: ((Int?) -> Void)?
    private let summary = UIStackView()
    private let status = label(.footnote, .systemOrange)
    private let title = label(.subheadline, .secondaryLabel)
    private let amount = label(.largeTitle, .label)
    private let detail = label(.body, .secondaryLabel)
    let clear = UIButton(type: .system)
    private let scale = label(.caption1, .secondaryLabel)
    private let start = label(.caption1, .secondaryLabel)
    private let end = label(.caption1, .secondaryLabel)
    private let plot = UIStackView()
    private let hint = label(.footnote, .secondaryLabel)

    private static func label(_ style: UIFont.TextStyle, _ color: UIColor) -> UILabel {
        let label = UILabel()
        label.font = .preferredFont(forTextStyle: style)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = color
        label.numberOfLines = 0
        return label
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        axis = .vertical
        spacing = 12
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 12, leading: 20, bottom: 0, trailing: 20)
        metric.selectedSegmentIndex = 0
        let duration = DateComponentsFormatter()
        duration.unitsStyle = .abbreviated
        for (index, days) in Self.ranges.enumerated() {
            let interval = days == 1 ? DateComponents(hour: 24) : DateComponents(day: days)
            range.insertSegment(withTitle: duration.string(from: interval), at: index, animated: false)
        }
        range.selectedSegmentIndex = 2
        filter.showsMenuAsPrimaryAction = true
        clear.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
        clear.accessibilityLabel = String(localized: "Show the full range")
        clear.addAction(UIAction { [weak self] _ in self?.chart.selectPeriod(nil) }, for: .touchUpInside)
        clear.widthAnchor.constraint(equalToConstant: 44).isActive = true
        clear.heightAnchor.constraint(equalToConstant: 44).isActive = true

        let text = UIStackView(arrangedSubviews: [title, amount, detail])
        text.axis = .vertical
        text.spacing = 2
        let heading = UIStackView(arrangedSubviews: [text, clear])
        heading.alignment = .top
        summary.axis = .vertical
        summary.spacing = 12
        summary.addArrangedSubview(heading)
        end.textAlignment = .right
        let ticks = UIStackView(arrangedSubviews: [start, end])
        ticks.distribution = .fillEqually
        ticks.semanticContentAttribute = .forceLeftToRight
        plot.axis = .vertical
        plot.spacing = 5
        plot.addArrangedSubview(scale)
        plot.addArrangedSubview(chart)
        plot.addArrangedSubview(ticks)
        chart.heightAnchor.constraint(equalToConstant: 170).isActive = true
        for view in [metric, range, filter] {
            let height = view.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .init(999)
            height.isActive = true
            addArrangedSubview(view)
        }
        setCustomSpacing(6, after: metric)
        setCustomSpacing(6, after: range)
        filter.isHidden = true
        status.isHidden = true
        addArrangedSubview(status)
    }

    func partialResults(_ message: String?) {
        status.text = message
        status.isHidden = message == nil
    }

    required init(coder: NSCoder) { fatalError() }

    func reset() {
        chart.onSelection = nil
        filter.isHidden = true
        summary.removeFromSuperview()
    }

    func configure(_ usage: TokenUsage, window: UsageWindow, metric: TokenUsage.Metric, selected: Int?) {
        chart.configure(usage, periods: window.periods, metric: metric, selected: selected)
        chart.onSelection = { [weak self] index, finished in
            self?.showSelection(usage, window: window, metric: metric)
            if finished { self?.onSelection?(index) }
        }
        guard usage.total.active else {
            summary.removeFromSuperview()
            return
        }
        if summary.superview == nil { addArrangedSubview(summary) }
        chart.accessibilityLabel = window.hourly ? String(localized: "Hourly usage") : String(localized: "Daily usage")
        start.text = window.periods.first?.tick
        end.text = window.periods.last?.tick
        if chart.peak > 0 {
            hint.removeFromSuperview()
            if plot.superview == nil { summary.addArrangedSubview(plot) }
            scale.text = metric == .cost ? chart.peak.formatted(.currency(code: "USD")) : chart.peak.formatted()
        } else {
            plot.removeFromSuperview()
            hint.text = metric == .cost ? String(localized: "Select Tokens to see activity.") : nil
            if hint.superview == nil { summary.addArrangedSubview(hint) }
        }
        showSelection(usage, window: window, metric: metric)
    }

    private func showSelection(_ usage: TokenUsage, window: UsageWindow, metric: TokenUsage.Metric) {
        let period = chart.selected.map { window.periods[$0] }
        let total = period.map { usage.days[$0.key] ?? .init() } ?? usage.total
        clear.isEnabled = period != nil
        clear.alpha = period == nil ? 0 : 1
        title.text = period?.label ?? (metric == .cost ? String(localized: "Raw token cost") : String(localized: "Processed tokens"))
        amount.text = metric == .cost ? total.amount : total.tokens.formatted()
        detail.text = metric == .cost ? total.tokenCount : total.amount
        chart.accessibilityValue = [title.text, total.amount, total.tokenCount].compactMap { $0 }.joined(separator: ", ")
    }
}
