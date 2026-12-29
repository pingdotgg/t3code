// Brave, Chrome and Safari tabs for Tandem's core tools, through JavaScript for Automation in an
// `osascript` child with a time limit. Values go in as arguments, never into the script text.

import AppKit

enum TandemBrowserApp: String, CaseIterable {
  case brave, chrome, safari

  var name: String {
    switch self {
    case .brave: "Brave Browser"
    case .chrome: "Google Chrome"
    case .safari: "Safari"
    }
  }

  var bundleId: String {
    switch self {
    case .brave: "com.brave.Browser"
    case .chrome: "com.google.Chrome"
    case .safari: "com.apple.Safari"
    }
  }

  var running: Bool {
    !NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).isEmpty
  }

  /// The frontmost browser, else the first running one.
  static func detect() -> TandemBrowserApp? {
    let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
    return allCases.first { $0.bundleId == front } ?? allCases.first { $0.running }
  }
}

private let tabScript = #"""
function run(argv) {
  const [name, safari, action, url, windowIndex, tabIndex] = argv;
  const app = Application(name);
  const isSafari = safari === "true";
  const wi = Number(windowIndex), ti = Number(tabIndex);
  const activeIndex = (w) => isSafari ? w.currentTab().index() : w.activeTabIndex();
  const describe = (w, windowNumber, tabNumber) => {
    const tab = w.tabs[tabNumber - 1];
    return {
      windowIndex: windowNumber, tabIndex: tabNumber,
      title: String((isSafari ? tab.name() : tab.title()) || ""), url: String(tab.url() || ""),
      active: tabNumber === activeIndex(w),
    };
  };
  if (action === "list") {
    if (!app.running()) return JSON.stringify({ tabs: [] });
    const tabs = [];
    app.windows().forEach((w, index) => {
      let active = -1;
      try { active = activeIndex(w); } catch (e) {}
      let titles, urls;
      try {
        titles = isSafari ? w.tabs.name() : w.tabs.title();
        urls = w.tabs.url();
      } catch (e) { return; }
      titles.forEach((title, t) => tabs.push({
        windowIndex: index + 1, tabIndex: t + 1, title: String(title || ""),
        url: String(urls[t] || ""), active: t + 1 === active,
      }));
    });
    return JSON.stringify({ tabs });
  }
  if (action === "open") {
    app.activate();
    if (app.windows.length === 0) {
      if (isSafari) app.Document().make(); else app.Window().make();
      app.windows[0].tabs[0].url = url;
      return JSON.stringify({ tab: describe(app.windows[0], 1, 1) });
    }
    const w = app.windows[0];
    w.tabs.push(app.Tab({ url }));
    const count = w.tabs.length;
    if (isSafari) w.currentTab = w.tabs[count - 1]; else w.activeTabIndex = count;
    return JSON.stringify({ tab: describe(w, 1, count) });
  }
  const windowNumber = wi || 1;
  if (windowNumber > app.windows.length) return JSON.stringify({ missing: true });
  const w = app.windows[windowNumber - 1];
  const tabNumber = ti || activeIndex(w);
  if (tabNumber < 1 || tabNumber > w.tabs.length) return JSON.stringify({ missing: true });
  if (action === "close") {
    w.tabs[tabNumber - 1].close();
    return JSON.stringify({ tab: null });
  }
  if (action === "navigate") {
    w.tabs[tabNumber - 1].url = url;
    return JSON.stringify({ tab: describe(w, windowNumber, tabNumber) });
  }
  if (isSafari) w.currentTab = w.tabs[tabNumber - 1]; else w.activeTabIndex = tabNumber;
  w.index = 1;
  app.activate();
  return JSON.stringify({ tab: describe(app.windows[0], 1, tabNumber) });
}
"""#

private func osascript(_ arguments: [String], timeout: TimeInterval) throws -> [String: Any] {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
  process.arguments = ["-l", "JavaScript", "-e", tabScript] + arguments
  let output = Pipe()
  let errors = Pipe()
  process.standardOutput = output
  process.standardError = errors
  let finished = DispatchSemaphore(value: 0)
  process.terminationHandler = { _ in finished.signal() }
  try process.run()
  // Read while it runs: a long tab list would fill the pipe and stall the child.
  var data = Data()
  var errorData = Data()
  let reading = DispatchGroup()
  DispatchQueue.global().async(group: reading) { data = output.fileHandleForReading.readDataToEndOfFile() }
  DispatchQueue.global().async(group: reading) {
    errorData = errors.fileHandleForReading.readDataToEndOfFile()
  }
  if finished.wait(timeout: .now() + timeout) == .timedOut {
    process.terminate()
    throw TandemFailure(
      "timed-out",
      "The browser did not answer in \(Int(timeout)) seconds. Check for a macOS permission prompt with tandem_read_screen, then retry.")
  }
  reading.wait()
  if process.terminationStatus != 0 {
    let message = String(decoding: errorData, as: UTF8.self)
    if message.contains("-1743") || message.localizedCaseInsensitiveContains("not authorized") {
      throw TandemFailure(
        "no-automation-access",
        "macOS has not allowed Tandem to control the browser. Ask the user to allow it in System Settings > Privacy & Security > Automation, then retry.")
    }
    throw TandemFailure(
      "browser-error",
      "The browser refused that: \(message.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)). Call tandem_list_tabs and retry.")
  }
  guard let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw TandemFailure("browser-error", "The browser's answer was unreadable. Call tandem_list_tabs and retry.")
  }
  return result
}

private func runTabs(
  _ browser: TandemBrowserApp, action: String, url: String = "", windowIndex: Int = 0,
  tabIndex: Int = 0, timeout: TimeInterval = 8
) throws -> [String: Any] {
  try osascript(
    [browser.name, String(browser == .safari), action, url, String(windowIndex), String(tabIndex)],
    timeout: timeout)
}

private func boundedTab(_ tab: [String: Any]) -> [String: Any] {
  tab.merging([
    "title": String((tab["title"] as? String ?? "").prefix(200)),
    "url": String((tab["url"] as? String ?? "").prefix(500)),
  ]) { _, new in new }
}

/// The URL showing in the browser's front window, or nil when it can't be read quickly.
func activeTabURL(_ browser: TandemBrowserApp) -> String? {
  guard let tabs = (try? runTabs(browser, action: "list", timeout: 4))?["tabs"] as? [[String: Any]]
  else { return nil }
  let active = tabs.first { $0["windowIndex"] as? Int == 1 && $0["active"] as? Bool == true }
  return (active?["url"] as? String).map { String($0.prefix(500)) }
}

private func requestedBrowser(_ request: [String: Any]) throws -> TandemBrowserApp {
  if let raw = request["browser"] as? String, let browser = TandemBrowserApp(rawValue: raw) {
    return browser
  }
  if let browser = TandemBrowserApp.detect() { return browser }
  throw TandemFailure(
    "no-browser", "No Brave, Chrome or Safari is running. Open one with tandem_manage_tab action open.")
}

func listTabs(_ request: [String: Any]) throws -> [String: Any] {
  let browser = try requestedBrowser(request)
  let limit = request["limit"] as? Int ?? 30
  let query = (request["query"] as? String ?? "").lowercased()
  let all = try runTabs(browser, action: "list")["tabs"] as? [[String: Any]] ?? []
  let matched = all.filter { tab in
    query.isEmpty
      || (tab["title"] as? String ?? "").lowercased().contains(query)
      || (tab["url"] as? String ?? "").lowercased().contains(query)
  }
  return [
    "browser": browser.rawValue,
    "tabs": matched.prefix(limit).map(boundedTab),
    "total": matched.count,
    "truncated": matched.count > limit,
  ]
}

func manageTab(_ request: [String: Any]) throws -> [String: Any] {
  let browser = try requestedBrowser(request)
  let action = request["action"] as? String ?? ""
  let url = request["url"] as? String ?? ""
  let windowIndex = request["windowIndex"] as? Int ?? 0
  let tabIndex = request["tabIndex"] as? Int ?? 0
  if (action == "open" || action == "navigate") && url.isEmpty {
    throw TandemFailure("invalid", "\(action) needs url.")
  }
  if (action == "close" || action == "activate") && (windowIndex < 1 || tabIndex < 1) {
    throw TandemFailure(
      "invalid", "\(action) needs windowIndex and tabIndex. Get them from tandem_list_tabs.")
  }
  if action != "open" && !browser.running {
    throw TandemFailure("no-browser", "\(browser.name) is not running. Use action open.")
  }
  if stopRequested() { throw Stopped() }
  let result = try runTabs(
    browser, action: action, url: url, windowIndex: windowIndex, tabIndex: tabIndex)
  if result["missing"] as? Bool == true {
    throw TandemFailure(
      "not-found", "No tab at window \(windowIndex) tab \(tabIndex). Call tandem_list_tabs.")
  }
  let tab: Any = (result["tab"] as? [String: Any]).map(boundedTab) ?? NSNull()
  return ["ok": true, "browser": browser.rawValue, "tab": tab]
}
