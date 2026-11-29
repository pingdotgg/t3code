public import Foundation
internal import NitroModules
internal import UIKit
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
  private var tokenWaiters: [CheckedContinuation<String, Error>] = []
  private var suppressedDeepLink: String?

  /// Call from `application(_:didFinishLaunchingWithOptions:)`: a tap that launched the app is
  /// only delivered to a delegate set before launch finishes.
  public func install() {
    UNUserNotificationCenter.current().delegate = self
  }

  public func open(_ url: URL) {
    let listener: (any Callback<(String), Void>)? = lock.withLock {
      if urlListener == nil { pendingURLs.append(url.absoluteString) }
      return urlListener
    }
    listener?.callAndForget(url.absoluteString)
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
