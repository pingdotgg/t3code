import AppKit

struct AppInfo {
  var name: String
  var bundleId: String?
  var pid: pid_t?
  var path: String?
  var active = false
  var hidden = false

  init(_ app: NSRunningApplication) {
    name =
      app.localizedName ?? app.bundleIdentifier ?? app.executableURL?.lastPathComponent
      ?? "pid \(app.processIdentifier)"
    bundleId = app.bundleIdentifier
    pid = app.processIdentifier
    path = app.bundleURL?.path ?? app.executableURL?.path
    active = app.isActive
    hidden = app.isHidden
  }

  init(bundleAt url: URL) {
    let bundle = Bundle(url: url)
    name =
      bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
      ?? bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String
      ?? url.deletingPathExtension().lastPathComponent
    bundleId = bundle?.bundleIdentifier
    path = url.path
  }

  var json: JSONObject {
    [
      "name": name, "bundleId": nullable(bundleId), "pid": nullable(pid.map { NSNumber(value: $0) }),
      "path": nullable(path), "active": active, "hidden": hidden,
    ]
  }
}

enum Resolved {
  case running(NSRunningApplication)
  case installed(URL)

  var info: AppInfo {
    switch self {
    case .running(let app): AppInfo(app)
    case .installed(let url): AppInfo(bundleAt: url)
    }
  }
}

enum Apps {
  private static let searchDirectories = [
    "/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
    NSHomeDirectory() + "/Applications", "/System/Library/CoreServices",
    "/System/Library/CoreServices/Applications",
  ]

  static func resolve(_ query: String) throws -> Resolved {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { throw Failure(.invalidRequest, "app is required.") }
    let name = query.lowercased().hasSuffix(".app") ? String(query.dropLast(4)) : query
    let running = NSWorkspace.shared.runningApplications
      .filter { !$0.isTerminated }
      .sorted { ($0.activationPolicy == .regular ? 0 : 1) < ($1.activationPolicy == .regular ? 0 : 1) }

    if let app = running.first(where: { $0.bundleIdentifier?.caseInsensitiveCompare(query) == .orderedSame }) {
      return .running(app)
    }
    if let app = running.first(where: { $0.localizedName?.caseInsensitiveCompare(name) == .orderedSame }) {
      return .running(app)
    }
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: query) {
      return located(url, among: running)
    }
    if let url = installed(named: name) { return located(url, among: running) }
    var isDirectory: ObjCBool = false
    if query.hasPrefix("/"), query.lowercased().hasSuffix(".app"),
      FileManager.default.fileExists(atPath: query, isDirectory: &isDirectory), isDirectory.boolValue
    {
      return located(URL(fileURLWithPath: query), among: running)
    }
    // A bundle id that is not installed under that exact id may still name the app it ends with.
    let bundleTail = query.contains(".") && !query.contains(" ") ? query.split(separator: ".").last.map(String.init) : nil
    let regular = running.filter { $0.activationPolicy == .regular }
    if let bundleTail {
      if let app = unique(regular.filter { $0.localizedName?.caseInsensitiveCompare(bundleTail) == .orderedSame }) {
        return .running(app)
      }
      if let url = installed(named: bundleTail) { return located(url, among: running) }
    }
    let byTail = regular.filter {
      $0.bundleIdentifier?.split(separator: ".").last?.caseInsensitiveCompare(name) == .orderedSame
    }
    if let app = unique(byTail) { return .running(app) }
    let containing = regular.filter { $0.localizedName?.range(of: name, options: .caseInsensitive) != nil }
    if let app = unique(containing) { return .running(app) }
    throw Failure(.appNotFound, "No app matches \(AX.quote(query)).")
  }

  private static func unique(_ apps: [NSRunningApplication]) -> NSRunningApplication? {
    apps.count == 1 ? apps[0] : nil
  }

  private static func installed(named name: String) -> URL? {
    let fileName = name + ".app"
    for directory in searchDirectories {
      let entries = (try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? []
      if let entry = entries.first(where: { $0.caseInsensitiveCompare(fileName) == .orderedSame }) {
        return URL(fileURLWithPath: directory).appendingPathComponent(entry)
      }
    }
    return nil
  }

  private static func located(_ url: URL, among running: [NSRunningApplication]) -> Resolved {
    let path = url.resolvingSymlinksInPath().path
    let bundleId = Bundle(url: url)?.bundleIdentifier
    let match = running.first {
      $0.bundleURL?.resolvingSymlinksInPath().path == path || (bundleId != nil && $0.bundleIdentifier == bundleId)
    }
    return match.map(Resolved.running) ?? .installed(url)
  }

  // Never activates: the user keeps working in their own app while the agent drives this one.
  // `hidden` keeps a newly launched app's windows off the screen as well.
  @MainActor
  static func open(_ query: String, hidden: Bool, waitForWindow: Bool) async throws -> JSONObject {
    switch try resolve(query) {
    case .running(let app):
      return AppInfo(app).json
    case .installed(let url):
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = false
      configuration.hides = hidden
      configuration.addsToRecentItems = false
      let app: NSRunningApplication
      do {
        app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
      } catch {
        throw Failure(.failed, "Could not open \(url.lastPathComponent): \(error.localizedDescription)")
      }
      if waitForWindow { await firstWindow(of: app.processIdentifier) }
      return AppInfo(app).json
    }
  }

  @MainActor
  private static func firstWindow(of pid: pid_t) async {
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.5)
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      if !((try? AX.windows(of: element)) ?? []).isEmpty { return }
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
  }
}
