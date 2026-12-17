public import Foundation
internal import NitroModules
public import UIKit
public import UserNotifications

/// App and scene delegate events for JavaScript: opened URLs, APNs registration and notification
/// taps. The app's delegates forward them here; each is held until JavaScript sets its listener,
/// so a cold-start link or tap is not lost.
public final class T3AppEvents: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
  public static let shared = T3AppEvents()

  private let lock = NSLock()
  private var pendingURLs: [String] = []
  private var urlListener: (any Callback<(String), Void>)?
  private var pendingResponses: [String] = []
  private var responseListener: (any Callback<(String), Void>)?
  private var pendingShortcuts: [String] = []
  private var shortcutListener: (any Callback<(String), Void>)?
  private var hasPendingIncomingShare = false
  private var incomingShareListener: (any Callback<(), Void>)?
  private var tokenWaiters: [CheckedContinuation<String, Error>] = []
  private var suppressedDeepLink: String?
  private var pendingIntents: [(id: String, envelope: String)] = []
  private var intentListener: (any Callback<(String), Void>)?
  private var intentReplies: [String: CheckedContinuation<String, Error>] = [:]

  public static let intentCatalogDidChange = Notification.Name("T3IntentCatalogDidChange")

  private var activeObserver: NSObjectProtocol?

  /// Call from `application(_:didFinishLaunchingWithOptions:)`: a tap that launched the app is
  /// only delivered to a delegate set before launch finishes.
  public func install() {
    UNUserNotificationCenter.current().delegate = self
    lock.withLock {
      guard activeObserver == nil else { return }
      activeObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didBecomeActiveNotification,
        object: nil,
        queue: nil
      ) { [weak self] _ in
        guard let self else { return }
        if let deepLink = self.lock.withLock({ self.suppressedDeepLink }) {
          self.removeDeliveredNotifications(forDeepLink: deepLink)
        }
      }
    }
  }

  public func open(_ url: URL) {
    if url.host == "incoming-share" {
      notifyIncomingShare()
      return
    }
    let listener: (any Callback<(String), Void>)? = lock.withLock {
      if urlListener == nil { pendingURLs.append(url.absoluteString) }
      return urlListener
    }
    listener?.callAndForget(url.absoluteString)
  }

  public func openShortcut(_ shortcutItem: UIApplicationShortcutItem) {
    let href: String?
    if let userInfoHref = shortcutItem.userInfo?["href"] as? String, !userInfoHref.isEmpty {
      href = userInfoHref
    } else if shortcutItem.type == "new-task" {
      href = "/new"
    } else if shortcutItem.type.hasPrefix("thread:") {
      href = String(shortcutItem.type.dropFirst("thread:".count))
    } else {
      href = nil
    }
    guard let href else { return }
    let listener: (any Callback<(String), Void>)? = lock.withLock {
      if shortcutListener == nil { pendingShortcuts.append(href) }
      return shortcutListener
    }
    listener?.callAndForget(href)
  }

  public func notifyIncomingShare() {
    let listener: (any Callback<(), Void>)? = lock.withLock {
      if incomingShareListener == nil { hasPendingIncomingShare = true }
      return incomingShareListener
    }
    listener?.callAndForget()
  }

  public func didRegisterForRemoteNotifications(deviceToken: Data) {
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    for waiter in takeTokenWaiters() { waiter.resume(returning: token) }
  }

  public func didFailToRegisterForRemoteNotifications(error: Error) {
    for waiter in takeTokenWaiters() { waiter.resume(throwing: error) }
  }

  func setOpenURLListener(_ listener: (any Callback<(String), Void>)?) {
    let pending: [String] = lock.withLock {
      urlListener = listener
      guard listener != nil else { return [] }
      defer { pendingURLs = [] }
      return pendingURLs
    }
    for url in pending { listener?.callAndForget(url) }
  }

  func setNotificationResponseListener(_ listener: (any Callback<(String), Void>)?) {
    let pending: [String] = lock.withLock {
      responseListener = listener
      guard listener != nil else { return [] }
      defer { pendingResponses = [] }
      return pendingResponses
    }
    for body in pending { listener?.callAndForget(body) }
  }

  func setForegroundSuppressedDeepLink(_ deepLink: String?) {
    lock.withLock { suppressedDeepLink = deepLink }
    if let deepLink {
      removeDeliveredNotifications(forDeepLink: deepLink)
    }
  }

  private func removeDeliveredNotifications(forDeepLink deepLink: String) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { notifications in
      let identifiers = notifications.compactMap { notification -> String? in
        guard let body = notification.request.content.userInfo["body"] as? [String: Any],
              body["retractHandled"] as? Bool == true,
              body["deepLink"] as? String == deepLink
        else { return nil }
        return notification.request.identifier
      }
      if !identifiers.isEmpty {
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
      }
    }
  }

  func setAppShortcutListener(_ listener: (any Callback<(String), Void>)?) {
    let pending: [String] = lock.withLock {
      shortcutListener = listener
      guard listener != nil else { return [] }
      defer { pendingShortcuts = [] }
      return pendingShortcuts
    }
    for href in pending { listener?.callAndForget(href) }
  }

  func setIncomingShareListener(_ listener: (any Callback<(), Void>)?) {
    let shouldNotify: Bool = lock.withLock {
      incomingShareListener = listener
      guard listener != nil else { return false }
      defer { hasPendingIncomingShare = false }
      return hasPendingIncomingShare
    }
    if shouldNotify { listener?.callAndForget() }
  }

  /// Hands an App Intent to JS as `{ id, request }` and waits for `resolveIntent(id, reply)`.
  public func dispatchIntent(_ requestJSON: String) async throws -> String {
    let id = UUID().uuidString
    // JS skips mutations past this. It's well before the 25 s timeout, so a request started at
    // the last moment (authorization can wait up to 6 s) still finishes before the caller gives up.
    let expiresAt = Int((Date().timeIntervalSince1970 + 15) * 1000)
    let envelope = "{\"id\":\"\(id)\",\"expiresAt\":\(expiresAt),\"request\":\(requestJSON)}"
    let timeout = Task {
      try await Task.sleep(for: .seconds(25))
      self.finishIntent(id, .failure(IntentTimeout()))
    }
    defer { timeout.cancel() }
    return try await withCheckedThrowingContinuation { continuation in
      let listener: (any Callback<(String), Void>)? = lock.withLock {
        intentReplies[id] = continuation
        if intentListener == nil { pendingIntents.append((id, envelope)) }
        return intentListener
      }
      listener?.callAndForget(envelope)
    }
  }

  public struct IntentTimeout: Error {}

  func resolveIntent(_ id: String, _ replyJSON: String) {
    finishIntent(id, .success(replyJSON))
  }

  private func finishIntent(_ id: String, _ result: Result<String, Error>) {
    // A request that timed out before JS attached must not run later.
    let continuation = lock.withLock {
      pendingIntents.removeAll { $0.id == id }
      return intentReplies.removeValue(forKey: id)
    }
    continuation?.resume(with: result)
  }

  func setIntentListener(_ listener: (any Callback<(String), Void>)?) {
    let pending: [String] = lock.withLock {
      intentListener = listener
      guard listener != nil else { return [] }
      defer { pendingIntents = [] }
      return pendingIntents.map(\.envelope)
    }
    for envelope in pending { listener?.callAndForget(envelope) }
  }

  func setIntentCatalog(_ json: String) {
    UserDefaults(suiteName: "group.com.t3tools.nitrotrial")?.set(json, forKey: "t3.intents.catalog")
    NotificationCenter.default.post(name: Self.intentCatalogDidChange, object: nil)
  }

  func registerForPushNotifications() async throws -> String {
    try await withCheckedThrowingContinuation { continuation in
      lock.withLock { tokenWaiters.append(continuation) }
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    }
  }

  private func takeTokenWaiters() -> [CheckedContinuation<String, Error>] {
    lock.withLock {
      defer { tokenWaiters = [] }
      return tokenWaiters
    }
  }

  /// The relay puts `{ environmentId, threadId, deepLink }` under `body`.
  private static func body(of notification: UNNotification) -> String? {
    guard
      let body = notification.request.content.userInfo["body"] as? [String: Any],
      JSONSerialization.isValidJSONObject(body),
      let data = try? JSONSerialization.data(withJSONObject: body)
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let deepLink = (notification.request.content.userInfo["body"] as? [String: Any])?["deepLink"]
    let suppressed = lock.withLock { suppressedDeepLink }
    // The thread on screen already shows what the notification says.
    if let deepLink = deepLink as? String, deepLink == suppressed {
      completionHandler([])
    } else {
      completionHandler([.banner, .list, .sound])
    }
  }

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    defer { completionHandler() }
    guard
      response.actionIdentifier == UNNotificationDefaultActionIdentifier,
      let body = Self.body(of: response.notification)
    else { return }
    let listener: (any Callback<(String), Void>)? = lock.withLock {
      if responseListener == nil { pendingResponses.append(body) }
      return responseListener
    }
    listener?.callAndForget(body)
  }
}
