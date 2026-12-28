#if canImport(ActivityKit)
public import ActivityKit
#endif
internal import Foundation
#if canImport(Intents)
internal import Intents
#endif
internal import NitroModules
internal import UIKit
#if canImport(WidgetKit)
internal import WidgetKit
#endif

/// Wire-compatible with T3 Connect's relay APNs Live Activity pushes (`content-state: { name, props }`).
#if canImport(ActivityKit)
@available(iOS 16.2, *)
public struct LiveActivityAttributes: ActivityAttributes {
  public var url: String?

  public struct ContentState: Codable, Hashable, Sendable {
    public var name: String
    public var props: String?

    public init(name: String, props: String?) {
      self.name = name
      self.props = props
    }
  }

  public init(url: String? = nil) {
    self.url = url
  }
}
#endif

/// Shared App Group container (`group.com.t3tools.nitrotrial`) for WidgetKit snapshots and Share Extension handoffs.
enum T3AppGroupStore {
  static let suiteName = "group.com.t3tools.nitrotrial"
  static let incomingShareKey = "t3.incomingShare.payloads"
  static let incomingShareTargetKey = "t3.incomingShare.targetId"

  private static let widgetQueue = DispatchQueue(
    label: "com.t3tools.nitrotrial.widget-snapshots",
    qos: .utility
  )
  private static let lock = NSLock()
  private static var lastPublishedJsonByKind: [String: String] = [:]

  private static func defaults() -> UserDefaults? {
    UserDefaults(suiteName: suiteName)
  }

  private static func widgetKey(for kind: String) -> String {
    "t3.widget.\(kind)"
  }

  private static func widgetExpiryKey(for kind: String) -> String {
    "t3.widget.\(kind).expiries"
  }

  static func hasInstalledWidget(kind: String) async -> Bool {
    #if canImport(WidgetKit)
    return await withCheckedContinuation { continuation in
      WidgetCenter.shared.getCurrentConfigurations { result in
        switch result {
        case .success(let widgets):
          continuation.resume(returning: widgets.contains { $0.kind == kind })
        case .failure:
          continuation.resume(returning: true)
        }
      }
    }
    #else
    return true
    #endif
  }

  /// One key per widget, written by the widget extension's toggle and counter intents, so a write
  /// never rewrites another widget's taps. See `readHomeWidgetEdits` in the spec.
  static let homeWidgetEditsPrefix = "t3.widget.HomeWidget.edits."

  static func readHomeWidgetEdits() -> String {
    guard let defaults = UserDefaults(suiteName: suiteName) else { return "{}" }
    var edits: [String: Any] = [:]
    for (name, value) in defaults.dictionaryRepresentation()
    where name.hasPrefix(homeWidgetEditsPrefix) {
      guard let raw = value as? String,
        let edit = try? JSONSerialization.jsonObject(with: Data(raw.utf8))
      else { continue }
      edits[String(name.dropFirst(homeWidgetEditsPrefix.count))] = edit
    }
    guard let data = try? JSONSerialization.data(withJSONObject: edits) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
  }

  static func removeHomeWidgetEdits(_ keys: [String], revs: [Double]) {
    guard let defaults = UserDefaults(suiteName: suiteName) else { return }
    for (key, rev) in zip(keys, revs) {
      let name = homeWidgetEditsPrefix + key
      guard let raw = defaults.string(forKey: name),
        let edit = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any],
        (edit["rev"] as? NSNumber)?.doubleValue == rev
      else { continue }
      defaults.removeObject(forKey: name)
    }
  }

  static func setWidgetSnapshot(kind: String, json: String, expiryTimestampsMs: [Double]) {
    let shouldPublish: Bool = lock.withLock {
      if lastPublishedJsonByKind[kind] == json { return false }
      lastPublishedJsonByKind[kind] = json
      return true
    }
    guard shouldPublish else { return }

    widgetQueue.async {
      guard let defaults = defaults() else { return }
      defaults.set(json, forKey: widgetKey(for: kind))
      defaults.set(expiryTimestampsMs, forKey: widgetExpiryKey(for: kind))
      #if canImport(WidgetKit)
      WidgetCenter.shared.reloadTimelines(ofKind: kind)
      #endif
    }
  }

  static func getIncomingSharePayloads() -> [IncomingSharePayload] {
    guard let defaults = defaults(),
      let raw = defaults.string(forKey: incomingShareKey),
      let data = raw.data(using: .utf8),
      let array = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
    else { return [] }

    return array.compactMap { item in
      guard let shareType = item["shareType"] as? String,
        let value = item["value"] as? String
      else { return nil }
      let mimeType = item["mimeType"] as? String ?? ""
      let originalName = item["originalName"] as? String ?? ""
      let sizeBytes: Double
      if let num = item["sizeBytes"] as? NSNumber {
        sizeBytes = num.doubleValue
      } else {
        sizeBytes = -1
      }
      return IncomingSharePayload(
        shareType: shareType,
        value: value,
        mimeType: mimeType,
        originalName: originalName,
        sizeBytes: sizeBytes
      )
    }
  }

  static func getIncomingShareTargetId() -> String? {
    guard let raw = defaults()?.string(forKey: incomingShareTargetKey) else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  static func clearIncomingSharePayloads() {
    guard let defaults = defaults() else { return }
    defaults.removeObject(forKey: incomingShareKey)
    defaults.removeObject(forKey: incomingShareTargetKey)
  }

  static func removeFileAtUri(_ uri: String) async {
    guard let url = URL(string: uri), url.isFileURL else { return }
    let standardized = url.standardizedFileURL.resolvingSymlinksInPath()
    let allowedRoots: [URL] = [
      try? FileManager.default.url(
        for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false
      ),
      FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: suiteName)?
        .appendingPathComponent("incoming-share", isDirectory: true),
    ].compactMap { $0?.standardizedFileURL.resolvingSymlinksInPath() }

    let isOwned = allowedRoots.contains { root in
      let prefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
      return standardized.path.hasPrefix(prefix) && standardized.path.count > prefix.count
    }
    guard isOwned else { return }
    try? FileManager.default.removeItem(at: standardized)
  }
}

/// Manages iOS ActivityKit Live Activities for `AgentActivity`.
final class T3LiveActivityManager: @unchecked Sendable {
  static let shared = T3LiveActivityManager()
  private static let activityName = "AgentActivity"

  private let lock = NSLock()
  private var pushTokenListener: (any Callback<(String, String), Void>)?
  private var observerTasks: [String: Task<Void, Never>] = [:]

  func areLiveActivitiesEnabled() -> Bool {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      return ActivityAuthorizationInfo().areActivitiesEnabled
    }
    #endif
    return false
  }

  func setPushTokenListener(_ listener: (any Callback<(String, String), Void>)?) {
    lock.withLock { pushTokenListener = listener }
  }

  func dismissEnded() {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      for activity in Activity<LiveActivityAttributes>.activities
      where activity.content.state.name == Self.activityName && activity.activityState == .ended {
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
      }
    }
    #endif
  }

  func activeIds() -> [String] {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let activities = Activity<LiveActivityAttributes>.activities.filter {
        $0.content.state.name == Self.activityName
          && ($0.activityState == .active || $0.activityState == .stale)
      }
      for activity in activities {
        observePushTokens(for: activity)
      }
      return activities.map(\.id)
    }
    #endif
    return []
  }

  func pushToken(for activityId: String) -> String? {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard
        let activity = Activity<LiveActivityAttributes>.activities.first(where: {
          $0.id == activityId
        }),
        let tokenData = activity.pushToken
      else { return nil }
      return Self.hex(tokenData)
    }
    #endif
    return nil
  }

  func start(propsJson: String, staleDateMs: Double) async -> String? {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard ActivityAuthorizationInfo().areActivitiesEnabled else { return nil }
      dismissEnded()
      let state = LiveActivityAttributes.ContentState(name: Self.activityName, props: propsJson)
      let staleDate: Date? = staleDateMs > 0 ? Date(timeIntervalSince1970: staleDateMs / 1000.0) : nil
      do {
        let activity = try Activity.request(
          attributes: LiveActivityAttributes(url: nil),
          content: ActivityContent(state: state, staleDate: staleDate),
          pushType: .token
        )
        observePushTokens(for: activity)
        return activity.id
      } catch {
        return nil
      }
    }
    #endif
    return nil
  }

  func update(activityId: String, propsJson: String, staleDateMs: Double) async {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      guard
        let activity = Activity<LiveActivityAttributes>.activities.first(where: {
          $0.id == activityId
        })
      else { return }
      let state = LiveActivityAttributes.ContentState(name: Self.activityName, props: propsJson)
      let staleDate: Date? = staleDateMs > 0 ? Date(timeIntervalSince1970: staleDateMs / 1000.0) : nil
      await activity.update(ActivityContent(state: state, staleDate: staleDate))
    }
    #endif
  }

  func endAll() async {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let activities = Activity<LiveActivityAttributes>.activities.filter {
        $0.content.state.name == Self.activityName
      }
      for activity in activities {
        cancelObserver(for: activity.id)
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }
    #endif
  }

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func observePushTokens(for activity: Activity<LiveActivityAttributes>) {
    let activityId = activity.id
    let alreadyObserving = lock.withLock { observerTasks[activityId] != nil }
    guard !alreadyObserving else { return }

    let task = Task { [weak self] in
      for await tokenData in activity.pushTokenUpdates {
        guard let self else { return }
        let token = Self.hex(tokenData)
        let listener = self.lock.withLock { self.pushTokenListener }
        listener?.callAndForget(activityId, token)
      }
      self?.cancelObserver(for: activityId)
    }
    lock.withLock { observerTasks[activityId] = task }
  }
  #endif

  private func cancelObserver(for activityId: String) {
    let task = lock.withLock { observerTasks.removeValue(forKey: activityId) }
    task?.cancel()
  }

  private static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }
}

/// Manages iOS Home Screen Quick Actions (`UIApplicationShortcutItem`).
enum T3AppShortcutsManager {
  static func setShortcuts(_ items: [AppShortcutItem]) {
    let snapshot = items
    DispatchQueue.main.async {
      UIApplication.shared.shortcutItems = snapshot.map { item in
        let symbolName = item.icon.isEmpty
          ? (item.id == "new-task" ? "square.and.pencil" : "text.bubble")
          : item.icon
        let icon = UIApplicationShortcutIcon(systemImageName: symbolName)
        return UIApplicationShortcutItem(
          type: item.id,
          localizedTitle: item.title,
          localizedSubtitle: item.subtitle.isEmpty ? nil : item.subtitle,
          icon: icon,
          userInfo: ["href": item.href as NSSecureCoding]
        )
      }
    }
  }
}

/// Donates and prunes iOS Share Sheet conversation suggestions via `INSendMessageIntent`.
enum T3ShareSuggestionsManager {
  private static let queue = DispatchQueue(
    label: "com.t3tools.nitrotrial.share-suggestions",
    qos: .utility
  )

  private static let palette: [UIColor] = [
    UIColor(red: 0.20, green: 0.44, blue: 0.88, alpha: 1.0),
    UIColor(red: 0.48, green: 0.31, blue: 0.84, alpha: 1.0),
    UIColor(red: 0.12, green: 0.57, blue: 0.49, alpha: 1.0),
    UIColor(red: 0.82, green: 0.42, blue: 0.16, alpha: 1.0),
    UIColor(red: 0.76, green: 0.25, blue: 0.44, alpha: 1.0),
    UIColor(red: 0.19, green: 0.52, blue: 0.68, alpha: 1.0),
  ]

  static func donate(_ target: ShareTargetItem) {
    #if canImport(Intents)
    let id = target.id.trimmingCharacters(in: .whitespacesAndNewlines)
    let title = target.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty, !title.isEmpty else { return }
    let kind = target.kind
    let monogram = target.monogram.isEmpty ? "T3" : target.monogram
    let seed = target.avatarSeed.isEmpty ? id : target.avatarSeed

    queue.async {
      guard let imageData = renderAvatarPNG(monogram: monogram, seed: seed, isProject: kind == "project") else {
        return
      }
      let avatar = INImage(imageData: imageData)
      let handle = INPersonHandle(value: id, type: .unknown)
      let recipient = INPerson(
        personHandle: handle,
        nameComponents: nil,
        displayName: title,
        image: avatar,
        contactIdentifier: nil,
        customIdentifier: id
      )
      let intent = INSendMessageIntent(
        recipients: [recipient],
        outgoingMessageType: .outgoingMessageText,
        content: nil,
        speakableGroupName: INSpeakableString(spokenPhrase: title),
        conversationIdentifier: id,
        serviceName: "T3 Code",
        sender: nil,
        attachments: nil
      )
      intent.setImage(avatar, forParameterNamed: \.speakableGroupName)

      let interaction = INInteraction(intent: intent, response: nil)
      interaction.groupIdentifier = id
      interaction.direction = .outgoing
      interaction.donate(completion: nil)
    }
    #endif
  }

  static func remove(ids: [String]) {
    #if canImport(Intents)
    let cleanIds = ids
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    guard !cleanIds.isEmpty else { return }
    queue.async {
      for groupId in cleanIds {
        INInteraction.delete(with: groupId, completion: nil)
      }
      INInteraction.delete(with: cleanIds, completion: nil)
    }
    #endif
  }

  private static func colorIndex(for seed: String) -> Int {
    var hash: UInt32 = 2_166_136_261
    for byte in seed.utf8 {
      hash ^= UInt32(byte)
      hash &*= 16_777_619
    }
    return Int(hash % UInt32(palette.count))
  }

  /// Renders a crisp 120×120 avatar PNG in memory so SpringBoard always gets non-nil `INImage` data.
  private static func renderAvatarPNG(monogram: String, seed: String, isProject: Bool) -> Data? {
    let size = CGSize(width: 120, height: 120)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    let image = renderer.image { context in
      let rect = CGRect(origin: .zero, size: size)
      let color = palette[colorIndex(for: seed)]
      let path = isProject
        ? UIBezierPath(roundedRect: rect, cornerRadius: 28)
        : UIBezierPath(ovalIn: rect)
      color.setFill()
      path.fill()

      if isProject,
        let symbol = UIImage(
          systemName: "folder.fill",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 50, weight: .semibold)
        )?.withTintColor(.white, renderingMode: .alwaysOriginal)
      {
        let symbolSize = symbol.size
        let origin = CGPoint(
          x: (size.width - symbolSize.width) / 2,
          y: (size.height - symbolSize.height) / 2
        )
        symbol.draw(at: origin)
        return
      }

      let label = String(monogram.prefix(2))
      let fontSize: CGFloat = label.count <= 1 ? 56 : 46
      let attributes: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: fontSize, weight: .bold),
        .foregroundColor: UIColor.white,
      ]
      let textSize = (label as NSString).size(withAttributes: attributes)
      let origin = CGPoint(
        x: (size.width - textSize.width) / 2,
        y: (size.height - textSize.height) / 2
      )
      (label as NSString).draw(at: origin, withAttributes: attributes)
    }
    return image.pngData()
  }
}
