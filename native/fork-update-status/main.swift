import AppKit
import Darwin
import Foundation

struct ProviderActivity: Decodable {
  let provider: String
  let instanceId: String
  let startedAt: TimeInterval
  let finishedAt: TimeInterval?
  let status: String
  let message: String?
  let pid: Int32

  var title: String { instanceId == provider ? provider : "\(provider) (\(instanceId))" }
}

struct UpdateStage: Codable {
  let id: String
  let startedAt: TimeInterval
  let finishedAt: TimeInterval?
}

struct UpdateStatus: Codable {
  let version: Int
  let runId: String
  let cancelToken: String?
  let pid: Int32
  let pgid: Int32
  let command: String
  let logPath: String
  let startedAt: TimeInterval
  let finishedAt: TimeInterval?
  let result: String
  let error: String?
  let detail: String?
  let builtSha: String?
  let stages: [UpdateStage]
}

let stageOrder = ["merge", "build", "prepare", "package", "install", "relaunch"]
let stageLabels = ["Merging branches", "Building", "Preparing app", "Packaging", "Installing", "Relaunching"]
let stageWeights = [3.0, 26.0, 5.0, 81.0, 8.0, 3.0]
let totalWeight = stageWeights.reduce(0, +)
let defaultOnStateImage = NSMenuItem().onStateImage

func elapsedText(_ seconds: TimeInterval) -> String {
  let total = max(0, Int(seconds.rounded(.down)))
  return String(format: "%d:%02d", total / 60, total % 60)
}

func progressFraction(_ status: UpdateStatus, now: TimeInterval) -> Double {
  guard let current = status.stages.last,
    let index = stageOrder.firstIndex(of: current.id)
  else { return 0 }
  let before = stageWeights.prefix(index).reduce(0, +)
  let elapsed = max(0, now - current.startedAt)
  return (before + min(elapsed, stageWeights[index] * 0.95)) / totalWeight
}

func processAlive(_ pid: Int32) -> Bool {
  if Darwin.kill(pid, 0) == 0 { return true }
  return errno == EPERM
}

func lineImage(fraction: Double, size: CGFloat = 12) -> NSImage {
  let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { _ in
    let center = NSPoint(x: size / 2, y: size / 2)
    let radius = size / 2 - 1.4
    NSColor.black.withAlphaComponent(0.3).setStroke()
    let ring = NSBezierPath()
    ring.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
    ring.lineWidth = 1.6
    ring.stroke()
    NSColor.black.setStroke()
    let arc = NSBezierPath()
    arc.appendArc(
      withCenter: center,
      radius: radius,
      startAngle: 90,
      endAngle: 90 - 360 * max(0, min(1, fraction)),
      clockwise: true
    )
    arc.lineWidth = 1.6
    arc.lineCapStyle = .round
    arc.stroke()
    return true
  }
  image.isTemplate = true
  return image
}

func statusImage(result: String, fraction: Double, startAngle: CGFloat = 90) -> NSImage {
  let size = 16.0
  let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { _ in
    let center = NSPoint(x: 8, y: 8)
    NSColor.black.setStroke()
    if result == "failed" {
      let triangle = NSBezierPath()
      triangle.move(to: NSPoint(x: 8, y: 1.8))
      triangle.line(to: NSPoint(x: 15, y: 14))
      triangle.line(to: NSPoint(x: 1, y: 14))
      triangle.close()
      triangle.lineWidth = 1.6
      triangle.lineJoinStyle = .round
      triangle.stroke()
      let mark = NSBezierPath()
      mark.move(to: NSPoint(x: 8, y: 6.4))
      mark.line(to: NSPoint(x: 8, y: 9.8))
      mark.lineWidth = 1.6
      mark.lineCapStyle = .round
      mark.stroke()
      NSColor.black.setFill()
      NSBezierPath(ovalIn: NSRect(x: 7.65, y: 11.55, width: 0.7, height: 0.7)).fill()
      return true
    }
    let radius = 6.5
    if result == "running" {
      NSColor.black.withAlphaComponent(0.3).setStroke()
      let faint = NSBezierPath()
      faint.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
      faint.lineWidth = 1.6
      faint.stroke()
      NSColor.black.setStroke()
      let arc = NSBezierPath()
      arc.appendArc(
        withCenter: center,
        radius: radius,
        startAngle: startAngle,
        endAngle: startAngle - 360 * max(0, min(1, fraction)),
        clockwise: true
      )
      arc.lineWidth = 1.6
      arc.lineCapStyle = .round
      arc.stroke()
      let arrow = NSBezierPath()
      arrow.move(to: NSPoint(x: 8, y: 4.9))
      arrow.line(to: NSPoint(x: 8, y: 10.3))
      arrow.move(to: NSPoint(x: 5.9, y: 8.3))
      arrow.line(to: NSPoint(x: 8, y: 10.4))
      arrow.line(to: NSPoint(x: 10.1, y: 8.3))
      arrow.lineWidth = 1.5
      arrow.lineCapStyle = .round
      arrow.lineJoinStyle = .round
      arrow.stroke()
      return true
    }
    let circle = NSBezierPath()
    circle.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
    circle.lineWidth = 1.6
    circle.stroke()
    let check = NSBezierPath()
    check.move(to: NSPoint(x: 5.2, y: 8.2))
    check.line(to: NSPoint(x: 7.1, y: 10.1))
    check.line(to: NSPoint(x: 10.9, y: 6.1))
    check.lineWidth = 1.6
    check.lineCapStyle = .round
    check.lineJoinStyle = .round
    check.stroke()
    return true
  }
  image.isTemplate = true
  return image
}

func failureImage() -> NSImage {
  let image = NSImage(size: NSSize(width: 12, height: 12), flipped: true) { _ in
    NSColor.systemRed.setStroke()
    let path = NSBezierPath()
    path.move(to: NSPoint(x: 2.5, y: 2.5))
    path.line(to: NSPoint(x: 9.5, y: 9.5))
    path.move(to: NSPoint(x: 9.5, y: 2.5))
    path.line(to: NSPoint(x: 2.5, y: 9.5))
    path.lineWidth = 1.6
    path.lineCapStyle = .round
    path.stroke()
    return true
  }
  image.isTemplate = false
  return image
}

func attributedLine(
  _ left: String,
  right: String?,
  bold: Bool = false,
  small: Bool = false,
  color: NSColor = .labelColor
) -> NSAttributedString {
  let size: CGFloat = small ? 11 : 13
  let leftFont = bold
    ? NSFont.boldSystemFont(ofSize: size)
    : NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
  let paragraph = NSMutableParagraphStyle()
  paragraph.tabStops = [NSTextTab(textAlignment: .right, location: 250, options: [:])]
  let result = NSMutableAttributedString(
    string: left,
    attributes: [
      .font: leftFont,
      .foregroundColor: color,
      .paragraphStyle: paragraph,
    ]
  )
  if let right {
    result.append(
      NSAttributedString(
        string: "\t\(right)",
        attributes: [
          .font: NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular),
          .foregroundColor: NSColor.secondaryLabelColor,
          .paragraphStyle: paragraph,
        ]
      )
    )
  }
  return result
}

final class StatusController: NSObject {
  let path: String
  let pidfilePath: String?
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
  let menu = NSMenu()
  var providers: [ProviderActivity] = []
  var status: UpdateStatus?
  var effectiveResult = "running"
  var timer: Timer?
  var menuSignature: String?

  let headerTag = 1
  let subtitleTag = 2
  let openLogTag = 10
  let cancelTag = 11
  let tryAgainTag = 12
  let dismissTag = 13
  let stageTagBase = 100

  init(path: String, pidfilePath: String?) {
    self.path = path
    self.pidfilePath = pidfilePath
    super.init()
  }

  func start() {
    menu.autoenablesItems = false
    item.menu = menu
    tick()
    let timer = Timer(timeInterval: 1, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
    RunLoop.current.add(timer, forMode: .common)
    self.timer = timer
  }

  func readStatus() -> UpdateStatus? {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return nil }
    return try? JSONDecoder().decode(UpdateStatus.self, from: data)
  }

  func readProviders(now: TimeInterval) -> [ProviderActivity] {
    let directory = URL(fileURLWithPath: path + ".providers", isDirectory: true)
    let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    return files.sorted { $0.path < $1.path }.compactMap { url in
      guard url.pathExtension == "json", let data = try? Data(contentsOf: url),
        let row = try? JSONDecoder().decode(ProviderActivity.self, from: data) else { return nil }
      if let finished = row.finishedAt {
        if now - finished <= 120 { return row }
      } else if row.pid > 0 && processAlive(row.pid) { return row }
      try? FileManager.default.removeItem(at: url)
      return nil
    }
  }

  @objc func tick() {
    let now = Date().timeIntervalSince1970
    providers = readProviders(now: now)
    status = visibleForkStatus(now: now)
    if let status { effectiveResult = status.result }
    guard status != nil || !providers.isEmpty else { quit(); return }
    rebuildMenu()
  }

  func visibleForkStatus(now: TimeInterval) -> UpdateStatus? {
    guard var next = readStatus() else { return nil }
    if next.result == "running" && !processAlive(next.pid) {
      next = UpdateStatus(
        version: next.version,
        runId: next.runId,
        cancelToken: nil,
        pid: next.pid,
        pgid: next.pgid,
        command: next.command,
        logPath: next.logPath,
        startedAt: next.startedAt,
        finishedAt: next.finishedAt,
        result: "failed",
        error: "Update stopped unexpectedly",
        detail: nil,
        builtSha: next.builtSha,
        stages: next.stages
      )
    }
    if next.result == "cancelled" { return nil }
    if next.result == "succeeded", let finishedAt = next.finishedAt, now - finishedAt > 120 { return nil }
    return next
  }

  func stageDuration(_ stage: UpdateStage, now: TimeInterval) -> TimeInterval {
    (stage.finishedAt ?? now) - stage.startedAt
  }

  func totalTime(_ status: UpdateStatus, now: TimeInterval) -> TimeInterval {
    (status.finishedAt ?? now) - status.startedAt
  }

  func structuralSignature(_ status: UpdateStatus) -> String {
    var parts = [effectiveResult]
    parts.append(contentsOf: status.stages.map { "\($0.id):\($0.finishedAt == nil ? "open" : "done")" })
    parts.append(status.builtSha == nil ? "no-sha" : "sha")
    parts.append(status.detail ?? status.error ?? "")
    return parts.joined(separator: "|")
  }

  func addGap() {
    let item = NSMenuItem()
    item.isEnabled = false
    item.view = NSView(frame: NSRect(x: 0, y: 0, width: 20, height: 6))
    menu.addItem(item)
  }

  func addHeader() {
    let item = NSMenuItem()
    item.tag = headerTag
    item.isEnabled = false
    menu.addItem(item)
  }

  func addSubtitle() {
    let item = NSMenuItem()
    item.tag = subtitleTag
    item.isEnabled = false
    menu.addItem(item)
  }

  func addStageRow(tag: Int) {
    let item = NSMenuItem()
    item.tag = tag
    item.isEnabled = false
    menu.addItem(item)
  }

  func addAction(_ title: String, tag: Int, action: Selector?, enabled: Bool = true) {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.tag = tag
    item.target = self
    item.isEnabled = enabled
    menu.addItem(item)
  }

  func buildMenuStructure(_ status: UpdateStatus) {
    menu.removeAllItems()
    if effectiveResult == "succeeded" {
      addHeader()
      if status.builtSha != nil { addSubtitle() }
      addGap()
      addAction("Open Log", tag: openLogTag, action: #selector(openLog))
      addAction("Dismiss", tag: dismissTag, action: #selector(dismissStatus))
      return
    }

    if effectiveResult == "failed" {
      addHeader()
      if let text = status.detail ?? status.error {
        let label = NSTextField(wrappingLabelWithString: text)
        label.font = .systemFont(ofSize: 11)
        label.textColor = .secondaryLabelColor
        let width: CGFloat = 250
        label.preferredMaxLayoutWidth = width
        let height = ceil(label.sizeThatFits(NSSize(width: width, height: .greatestFiniteMagnitude)).height)
        label.frame = NSRect(x: 29, y: 3, width: width, height: height)
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 29 + width + 12, height: height + 6))
        view.addSubview(label)
        let row = NSMenuItem()
        row.view = view
        menu.addItem(row)
      }
      for stage in status.stages {
        guard let index = stageOrder.firstIndex(of: stage.id) else { continue }
        addStageRow(tag: stageTagBase + index)
      }
      addGap()
      addAction("Open Log", tag: openLogTag, action: #selector(openLog))
      addAction("Try Again", tag: tryAgainTag, action: #selector(tryAgain))
      addAction("Dismiss", tag: dismissTag, action: #selector(dismissStatus))
      return
    }

    addHeader()
    for index in stageOrder.indices {
      addStageRow(tag: stageTagBase + index)
    }
    addGap()
    addAction("Open Log", tag: openLogTag, action: #selector(openLog))
    addAction("Cancel Update", tag: cancelTag, action: #selector(cancelUpdate))
  }

  func updateHeader(left: String, right: String) {
    guard let header = menu.item(withTag: headerTag) else { return }
    header.attributedTitle = attributedLine(left, right: right, bold: true)
  }

  func updateStageRow(
    tag: Int,
    label: String,
    time: String?,
    state: NSControl.StateValue,
    onStateImage: NSImage?,
    color: NSColor
  ) {
    guard let row = menu.item(withTag: tag) else { return }
    row.isEnabled = false
    row.state = state
    row.onStateImage = onStateImage ?? defaultOnStateImage
    row.attributedTitle = attributedLine(label, right: time, color: color)
  }

  func updateMenuContent(_ status: UpdateStatus, now: TimeInterval) {
    let fraction = progressFraction(status, now: now)
    item.button?.image = statusImage(result: effectiveResult, fraction: fraction)

    if effectiveResult == "succeeded" {
      updateHeader(left: "T3 Code updated", right: elapsedText(totalTime(status, now: now)))
      if let sha = status.builtSha, let subtitle = menu.item(withTag: subtitleTag) {
        subtitle.attributedTitle = attributedLine(
          "Now on fork/live \(sha.prefix(7))",
          right: nil,
          small: true,
          color: .secondaryLabelColor
        )
      }
      return
    }

    if effectiveResult == "failed" {
      updateHeader(left: "Update failed", right: elapsedText(totalTime(status, now: now)))
      for (offset, stage) in status.stages.enumerated() {
        guard let index = stageOrder.firstIndex(of: stage.id) else { continue }
        let isLast = offset == status.stages.count - 1
        updateStageRow(
          tag: stageTagBase + index,
          label: stageLabels[index],
          time: elapsedText(stageDuration(stage, now: now)),
          state: .on,
          onStateImage: isLast ? failureImage() : nil,
          color: .labelColor
        )
      }
      return
    }

    updateHeader(left: "Updating T3 Code", right: elapsedText(totalTime(status, now: now)))
    let currentIndex = status.stages.last.flatMap { stageOrder.firstIndex(of: $0.id) } ?? 0
    for index in stageOrder.indices {
      if let stage = status.stages.first(where: { $0.id == stageOrder[index] }), stage.finishedAt != nil {
        updateStageRow(
          tag: stageTagBase + index,
          label: stageLabels[index],
          time: elapsedText(stageDuration(stage, now: now)),
          state: .on,
          onStateImage: nil,
          color: .labelColor
        )
      } else if index == currentIndex, let stage = status.stages.last {
        let elapsed = max(0, now - stage.startedAt)
        let ownFraction = min(elapsed / stageWeights[index], 0.95)
        updateStageRow(
          tag: stageTagBase + index,
          label: stageLabels[index],
          time: elapsedText(elapsed),
          state: .on,
          onStateImage: lineImage(fraction: ownFraction),
          color: .labelColor
        )
      } else {
        updateStageRow(
          tag: stageTagBase + index,
          label: stageLabels[index],
          time: nil,
          state: .off,
          onStateImage: nil,
          color: .tertiaryLabelColor
        )
      }
    }
    menu.item(withTag: cancelTag)?.isEnabled = currentIndex < 4 && status.cancelToken != nil
  }

  func rebuildMenu() {
    let now = Date().timeIntervalSince1970
    let signature = (status.map(structuralSignature) ?? "no-fork") + ":providers:\(providers.count)"
    let providerTagBase = 1000
    if signature != menuSignature {
      menuSignature = signature
      if let status { buildMenuStructure(status) } else { menu.removeAllItems() }
      if !providers.isEmpty {
        if status != nil { menu.addItem(.separator()) }
        let heading = NSMenuItem()
        heading.attributedTitle = attributedLine("Provider updates", right: nil, bold: true)
        heading.isEnabled = false
        menu.addItem(heading)
        for index in providers.indices {
          addStageRow(tag: providerTagBase + index * 2)
          addStageRow(tag: providerTagBase + index * 2 + 1)
        }
      }
    }
    if let status { updateMenuContent(status, now: now) }
    for (index, provider) in providers.enumerated() {
      let row = menu.item(withTag: providerTagBase + index * 2)
      row?.attributedTitle = attributedLine(provider.title, right: elapsedText((provider.finishedAt ?? now) - provider.startedAt))
      let detail = menu.item(withTag: providerTagBase + index * 2 + 1)
      let text = provider.message ?? provider.status.capitalized
      let summary = text.count > 55 ? String(text.prefix(54)) + "…" : text
      detail?.attributedTitle = attributedLine(summary, right: nil, small: true, color: .secondaryLabelColor)
      detail?.toolTip = text
    }
    let activeProviders = providers.filter { $0.finishedAt == nil }
    if !activeProviders.isEmpty && (status == nil || effectiveResult != "running") {
      item.button?.image = statusImage(result: "running", fraction: 0.35, startAngle: now.truncatingRemainder(dividingBy: 6) * 60)
    } else if status == nil {
      let failed = providers.contains { $0.status == "failed" || $0.status == "unchanged" }
      item.button?.image = statusImage(result: failed ? "failed" : "succeeded", fraction: 0)
    }
  }

  @objc func openLog() {
    guard let status else { return }
    NSWorkspace.shared.open(URL(fileURLWithPath: status.logPath))
  }

  @objc func cancelUpdate() {
    guard let token = status?.cancelToken, UUID(uuidString: token) != nil else { return }
    let gate = "\(path).cancel-\(token)"
    _ = Darwin.rename("\(gate).open", "\(gate).requested")
  }

  @objc func tryAgain() {
    guard let status else { return }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/bash")
    process.arguments = [
      "-c",
      "set -m; nohup /bin/zsh -lc \"$1\" </dev/null >/dev/null 2>&1 & disown",
      "fork-updater",
      status.command,
    ]
    try? process.run()
  }

  @objc func dismissStatus() {
    try? FileManager.default.removeItem(atPath: path)
    tick()
  }

  func quit() {
    if let pidfilePath,
      let contents = try? String(contentsOfFile: pidfilePath, encoding: .utf8),
      Int(contents.trimmingCharacters(in: .whitespacesAndNewlines)) == Int(getpid())
    {
      try? FileManager.default.removeItem(atPath: pidfilePath)
    }
    NSApplication.shared.terminate(nil)
  }
}

guard CommandLine.arguments.count >= 2 else { exit(2) }
// The fork shell and provider servers can start the helper at the same time.
let lockFD = Darwin.open(CommandLine.arguments[1] + ".helper.lock", O_CREAT | O_RDWR, 0o600)
guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { exit(0) }
if CommandLine.arguments.count >= 3 {
  try? String(getpid()).write(toFile: CommandLine.arguments[2], atomically: true, encoding: .utf8)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = StatusController(
  path: CommandLine.arguments[1],
  pidfilePath: CommandLine.arguments.count >= 3 ? CommandLine.arguments[2] : nil
)
controller.start()
app.run()
