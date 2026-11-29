internal import QuartzCore
internal import ReactNitroRenderer
internal import UIKit

/// Records frames that miss their vsync, with the list binds and applies that ran inside them. Off by default:
/// a running display link keeps ProMotion at its top rate, so it costs battery while on.
@MainActor
final class HitchMonitor: NSObject {
  static let shared = HitchMonitor()
  private static let enabledKey = "t3.hitchMonitor.enabled"

  private struct Hitch {
    let at: CFTimeInterval
    let duration: CFTimeInterval
    let budget: CFTimeInterval
    let binds: [ListBindLog.Entry]
  }

  private var link: CADisplayLink?
  private var lastTimestamp: CFTimeInterval = 0
  private var startedAt: CFTimeInterval = 0
  private var frames = 0
  private var hitchTime: CFTimeInterval = 0
  private var hitches: [Hitch] = []

  var isEnabled: Bool { UserDefaults.standard.bool(forKey: Self.enabledKey) }

  func setEnabled(_ enabled: Bool) {
    UserDefaults.standard.set(enabled, forKey: Self.enabledKey)
    enabled ? start() : stop()
  }

  func startIfEnabled() {
    if isEnabled { start() }
  }

  func clear() {
    frames = 0
    hitchTime = 0
    hitches = []
    startedAt = CACurrentMediaTime()
  }

  private func start() {
    guard link == nil else { return }
    clear()
    lastTimestamp = 0
    let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    link.add(to: .main, forMode: .common)
    self.link = link
  }

  private func stop() {
    link?.invalidate()
    link = nil
  }

  @objc private func tick(_ link: CADisplayLink) {
    let budget = link.targetTimestamp - link.timestamp
    defer { lastTimestamp = link.timestamp }
    guard lastTimestamp > 0, budget > 0 else { return }
    frames += 1
    let delta = link.timestamp - lastTimestamp
    // Half a frame of slack: a frame counts as dropped once it misses its vsync.
    guard delta > budget * 1.5 else { return }
    hitchTime += delta - budget
    let binds = ListBindLog.entries.filter { $0.end >= lastTimestamp && $0.start <= link.timestamp }
    hitches.append(Hitch(at: link.timestamp, duration: delta, budget: budget, binds: binds))
    if hitches.count > 300 { hitches.removeFirst(hitches.count - 300) }
  }

  func report() -> String {
    let elapsed = max(CACurrentMediaTime() - startedAt, 0.001)
    let device = UIDevice.current
    let info = Bundle.main.infoDictionary
    var lines = [
      "T3 Nitro frame hitches",
      "App \(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?")), \(device.model) iOS \(device.systemVersion)",
      "Recording: \(isEnabled ? "on" : "off"), \(String(format: "%.0f", elapsed)) s, \(frames) frames, \(hitches.count) hitches",
      "Hitch time: \(String(format: "%.0f", hitchTime * 1000)) ms (\(String(format: "%.1f", hitchTime * 1000 / elapsed)) ms/s)",
      "",
    ]
    var byType: [String: (count: Int, total: Double, max: Double)] = [:]
    for hitch in hitches {
      for bind in hitch.binds {
        let ms = (bind.end - bind.start) * 1000
        let current = byType[bind.type] ?? (0, 0, 0)
        byType[bind.type] = (current.count + 1, current.total + ms, max(current.max, ms))
      }
    }
    if !byType.isEmpty {
      lines.append("Work inside hitches (row binds, list applies):")
      for (type, stats) in byType.sorted(by: { $0.value.total > $1.value.total }) {
        lines.append(
          "  \(type): \(stats.count)×, \(String(format: "%.1f", stats.total)) ms total, max \(String(format: "%.1f", stats.max)) ms")
      }
      lines.append("")
    }
    lines.append("Recent hitches (s since start, frame ms, budget ms, binds):")
    for hitch in hitches.suffix(80) {
      let binds = hitch.binds.map { "\($0.type) \(String(format: "%.1f", ($0.end - $0.start) * 1000))" }
      lines.append(
        "  \(String(format: "%.2f", hitch.at - startedAt)) \(String(format: "%.1f", hitch.duration * 1000)) \(String(format: "%.1f", hitch.budget * 1000)) \(binds.isEmpty ? "-" : binds.joined(separator: ", "))")
    }
    return lines.joined(separator: "\n")
  }
}
