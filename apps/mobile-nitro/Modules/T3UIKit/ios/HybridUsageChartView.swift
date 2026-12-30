internal import Charts
internal import Combine
internal import CoreGraphics
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import SwiftUI
internal import UIKit

final class HybridUsageChartView: HybridUsageChartViewSpec {
  typealias AllowedChildrenType = Never

  let view = UsageChartHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var dataJson: String = ""
  var ruleColor: String = "#888888"

  private var appliedDataJson = ""
  private var appliedRuleColor = ""

  func afterUpdate() throws {
    if dataJson != appliedDataJson || ruleColor != appliedRuleColor {
      appliedDataJson = dataJson
      appliedRuleColor = ruleColor
      view.update(dataJson: dataJson, ruleColorHex: ruleColor)
    }
  }

  func setOnSelectIndex(listener: (any Callback<(Double), Void>)?) throws {
    view.onSelectIndex = listener
  }
}

private struct ChartSegmentDTO: Decodable {
  let provider: String
  let value: Double
  let color: String
}

private struct ChartBucketDTO: Decodable {
  let day: String
  let total: Double
  let segments: [ChartSegmentDTO]
}

private struct ChartBarMark: Identifiable {
  let id: String
  let bucketIndex: Int
  let day: String
  let provider: String
  let value: Double
  let color: SwiftUI.Color
}

private final class UsageChartModel: ObservableObject {
  @Published var buckets: [ChartBucketDTO] = []
  @Published var marks: [ChartBarMark] = []
  @Published var selectedIndex: Int? = nil
  @Published var ruleColor: SwiftUI.Color = .secondary
}

final class UsageChartHostView: UIView {
  private let model = UsageChartModel()
  private var hostingController: UIHostingController<UsageChartSwiftUIView>?
  private let haptic = UISelectionFeedbackGenerator()

  var onSelectIndex: (any Callback<(Double), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    let rootView = UsageChartSwiftUIView(model: model) { [weak self] index in
      guard let self else { return }
      if index >= 0 {
        self.haptic.selectionChanged()
      }
      self.onSelectIndex?.callAndForget(Double(index))
    }
    let hosting = UIHostingController(rootView: rootView)
    // SwiftUI pushes a fixed-height chart down by any safe area the host overlaps, so the bars
    // leave their card while it scrolls under the navigation bar.
    if #available(iOS 16.4, *) { hosting.safeAreaRegions = [] }
    hosting.view.backgroundColor = .clear
    hostingController = hosting
    addSubview(hosting.view)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    hostingController?.view.frame = bounds
  }

  func update(dataJson: String, ruleColorHex: String) {
    model.ruleColor = Self.color(from: ruleColorHex) ?? .secondary
    guard let data = dataJson.data(using: .utf8),
      let parsed = try? JSONDecoder().decode([ChartBucketDTO].self, from: data)
    else {
      model.buckets = []
      model.marks = []
      model.selectedIndex = nil
      return
    }
    var marks: [ChartBarMark] = []
    for (bucketIndex, bucket) in parsed.enumerated() {
      if bucket.segments.isEmpty {
        marks.append(
          ChartBarMark(
            id: "\(bucketIndex):empty",
            bucketIndex: bucketIndex,
            day: bucket.day,
            provider: "__empty",
            value: 0,
            color: .clear
          ))
      } else {
        for segment in bucket.segments {
          marks.append(
            ChartBarMark(
              id: "\(bucketIndex):\(segment.provider)",
              bucketIndex: bucketIndex,
              day: bucket.day,
              provider: segment.provider,
              value: segment.value,
              color: Self.color(from: segment.color) ?? .secondary
            ))
        }
      }
    }
    model.buckets = parsed
    model.marks = marks
    if let selected = model.selectedIndex, selected >= parsed.count {
      model.selectedIndex = nil
    }
  }

  private static func color(from hex: String) -> SwiftUI.Color? {
    let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    let raw = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
    guard raw.count == 6 || raw.count == 8, let value = UInt64(raw, radix: 16) else { return nil }
    let rgba = raw.count == 6 ? (value << 8) | 0xFF : value
    return SwiftUI.Color(
      .sRGB,
      red: Double((rgba >> 24) & 0xFF) / 255.0,
      green: Double((rgba >> 16) & 0xFF) / 255.0,
      blue: Double((rgba >> 8) & 0xFF) / 255.0,
      opacity: Double(rgba & 0xFF) / 255.0
    )
  }
}

private struct UsageChartSwiftUIView: SwiftUI.View {
  @ObservedObject var model: UsageChartModel
  let onSelect: (Int) -> Void

  var body: some SwiftUI.View {
    let chart = Chart {
      ForEach(model.marks) { mark in
        BarMark(
          x: .value("Period", mark.bucketIndex),
          y: .value("Value", mark.value)
        )
        .foregroundStyle(mark.color)
        .cornerRadius(2)
        .opacity(
          model.selectedIndex == nil || model.selectedIndex == mark.bucketIndex ? 1.0 : 0.35
        )
      }
      if let selected = model.selectedIndex {
        RuleMark(x: .value("Selected", selected))
          .foregroundStyle(model.ruleColor.opacity(0.65))
          .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
      }
    }
    .chartXAxis(.hidden)
    .chartYAxis(.hidden)
    .chartLegend(.hidden)
    .chartXScale(domain: -0.5 ... Double(max(model.buckets.count - 1, 0)) + 0.5)
    .animation(.easeOut(duration: 0.2), value: model.buckets.count)
    .chartOverlay { proxy in
      GeometryReader { geometry in
        Rectangle()
          .fill(.clear)
          .contentShape(Rectangle())
          .gesture(
            DragGesture(minimumDistance: 0)
              .onChanged { value in
                guard !model.buckets.isEmpty else { return }
                let plotFrame: CGRect
                if #available(iOS 17, *) {
                  plotFrame = proxy.plotFrame.map { geometry[$0] } ?? geometry.frame(in: .local)
                } else {
                  plotFrame = geometry[proxy.plotAreaFrame]
                }
                let relativeX = value.location.x - plotFrame.origin.x
                guard plotFrame.width > 0 else { return }
                let ratio = max(0, min(0.9999, relativeX / plotFrame.width))
                let index = Int(floor(ratio * Double(model.buckets.count)))
                let clamped = max(0, min(model.buckets.count - 1, index))
                if model.selectedIndex != clamped {
                  model.selectedIndex = clamped
                  onSelect(clamped)
                }
              }
              .onEnded { _ in
                if model.selectedIndex != nil {
                  model.selectedIndex = nil
                  onSelect(-1)
                }
              }
          )
      }
    }
    if #available(iOS 16.4, *) {
      chart
    } else {
      chart.ignoresSafeArea()
    }
  }
}
