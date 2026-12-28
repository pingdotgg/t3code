internal import QuartzCore
internal import NitroUIRenderer
internal import UIKit
internal import os

/// Records frames that miss their vsync, with the list binds and applies that ran inside them. Off by default:
/// a running display link keeps ProMotion at its top rate, so it costs battery while on.
@MainActor
final class HitchMonitor: NSObject {
  static let shared = HitchMonitor()
  private static let enabledKey = "t3.hitchMonitor.enabled"
  private static let traceLog = OSLog(subsystem: "com.cabricode.mobile", category: .pointsOfInterest)

  private struct Hitch {
    let at: CFTimeInterval
    let duration: CFTimeInterval
    let budget: CFTimeInterval
    let scrolling: Bool
    let binds: [ListBindLog.Entry]
  }

  private var link: CADisplayLink?
  private var lastTimestamp: CFTimeInterval = 0
  private var startedAt: CFTimeInterval = 0
  private var stoppedAt: CFTimeInterval?
  private var frames = 0
  private var hitchCount = 0
  private var hitchTime: CFTimeInterval = 0
  private var hitches: [Hitch] = []
  private var wasScrolling = false
  private var scrollSignpost: OSSignpostID?
  private var phaseSignpost: (phase: ListScrollActivity.Phase, id: OSSignpostID)?
  private var scrollFrames = 0
  private var scrollDuration: CFTimeInterval = 0
  private var scrollHitches = 0
  private var worstScrollGap: CFTimeInterval = 0

  var isEnabled: Bool { UserDefaults.standard.bool(forKey: Self.enabledKey) }

  func setEnabled(_ enabled: Bool) {
    UserDefaults.standard.set(enabled, forKey: Self.enabledKey)
    enabled ? start() : stop()
  }

  func startIfEnabled() {
    if isEnabled { start() }
  }

  func clear() {
    updateScrollSignposts(phase: nil)
    frames = 0
    hitchCount = 0
    hitchTime = 0
    hitches = []
    lastTimestamp = 0
    wasScrolling = false
    scrollFrames = 0
    scrollDuration = 0
    scrollHitches = 0
    worstScrollGap = 0
    startedAt = CACurrentMediaTime()
    stoppedAt = nil
  }

  private func start() {
    guard link == nil else { return }
    clear()
    let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    link.add(to: .main, forMode: .common)
    self.link = link
  }

  private func stop() {
    guard let link else { return }
    updateScrollSignposts(phase: nil)
    stoppedAt = CACurrentMediaTime()
    link.invalidate()
    self.link = nil
  }

  private func updateScrollSignposts(phase: ListScrollActivity.Phase?) {
    if phaseSignpost?.phase != phase {
      if let previous = phaseSignpost {
        os_signpost(.end, log: Self.traceLog, name: signpostName(previous.phase), signpostID: previous.id)
      }
      phaseSignpost = phase.map { phase in
        let id = OSSignpostID(log: Self.traceLog)
        os_signpost(.begin, log: Self.traceLog, name: signpostName(phase), signpostID: id)
        return (phase, id)
      }
    }
    if phase != nil {
      guard scrollSignpost == nil else { return }
      let id = OSSignpostID(log: Self.traceLog)
      scrollSignpost = id
      os_signpost(.begin, log: Self.traceLog, name: "Native touch list scroll", signpostID: id)
    } else if let id = scrollSignpost {
      os_signpost(.end, log: Self.traceLog, name: "Native touch list scroll", signpostID: id)
      scrollSignpost = nil
    }
  }

  private func signpostName(_ phase: ListScrollActivity.Phase) -> StaticString {
    switch phase {
    case .dragging: "Native list dragging"
    case .decelerating: "Native list decelerating"
    }
  }

  @objc private func tick(_ link: CADisplayLink) {
    let budget = link.targetTimestamp - link.timestamp
    let phase = ListScrollActivity.phase
    let scrolling = phase != nil
    updateScrollSignposts(phase: phase)
    defer {
      lastTimestamp = link.timestamp
      wasScrolling = scrolling
    }
    guard lastTimestamp > 0, budget > 0 else { return }
    frames += 1
    let delta = link.timestamp - lastTimestamp
    // Half a frame of slack: a frame counts as dropped once it misses its vsync.
    let hitched = delta > budget * 1.5
    let scrollInterval = wasScrolling && scrolling
    if scrollInterval {
      scrollFrames += 1
      scrollDuration += delta
      worstScrollGap = max(worstScrollGap, delta)
      if hitched { scrollHitches += 1 }
    }
    guard hitched else { return }
    if scrollInterval {
      os_signpost(.event, log: Self.traceLog, name: "Scroll display-link hitch", "gap_ms=%{public}.2f", delta * 1000)
    }
    hitchCount += 1
    hitchTime += delta - budget
    let binds = ListBindLog.entries.filter { $0.end >= lastTimestamp && $0.start <= link.timestamp }
    hitches.append(Hitch(at: link.timestamp, duration: delta, budget: budget, scrolling: scrollInterval, binds: binds))
    if hitches.count > 300 { hitches.removeFirst(hitches.count - 300) }
  }

  func report() -> String {
    let end = stoppedAt ?? (link == nil ? startedAt : CACurrentMediaTime())
    let elapsed = max(end - startedAt, 0.001)
    let device = UIDevice.current
    let info = Bundle.main.infoDictionary
    var lines = [
      "CabriCode Nitro frame hitches",
      "App \(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?")), \(device.model) iOS \(device.systemVersion)",
      "Recording: \(isEnabled ? "on" : "off"), \(String(format: "%.0f", elapsed)) s, \(frames) frames, \(hitchCount) hitches",
      "Hitch time: \(String(format: "%.0f", hitchTime * 1000)) ms (\(String(format: "%.1f", hitchTime * 1000 / elapsed)) ms/s)",
    ]
    if scrollDuration > 0 {
      lines.append(
        "Native list scrolling: \(String(format: "%.2f", scrollDuration)) s, \(scrollFrames) display-link callbacks (\(String(format: "%.1f", Double(scrollFrames) / scrollDuration)) Hz), \(scrollHitches) hitches, worst gap \(String(format: "%.1f", worstScrollGap * 1000)) ms")
    }
    lines.append("")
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
    lines.append("Recent hitches (s since start, frame ms, budget ms, activity, binds):")
    for hitch in hitches.suffix(80) {
      let binds = hitch.binds.map { "\($0.type) \(String(format: "%.1f", ($0.end - $0.start) * 1000))" }
      let activity = hitch.scrolling ? "scroll" : "-"
      lines.append(
        "  \(String(format: "%.2f", hitch.at - startedAt)) \(String(format: "%.1f", hitch.duration * 1000)) \(String(format: "%.1f", hitch.budget * 1000)) \(activity) \(binds.isEmpty ? "-" : binds.joined(separator: ", "))")
    }
    return lines.joined(separator: "\n")
  }
}
