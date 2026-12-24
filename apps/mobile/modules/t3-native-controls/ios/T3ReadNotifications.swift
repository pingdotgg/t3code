import Foundation
public import UIKit
import UserNotifications

public enum T3ReadNotifications {
  private static let timestamp = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

  public static func receive(
    _ userInfo: [AnyHashable: Any],
    completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard
      let body = userInfo["body"] as? [String: Any],
      let environmentId = body["environmentId"] as? String,
      let threadId = body["threadId"] as? String,
      let readThrough = body["readThrough"] as? String,
      let cutoff = try? timestamp.parse(readThrough)
    else { return completionHandler(.noData) }
    dismiss(
      environmentId: environmentId, threadId: threadId,
      readThrough: (cutoff.timeIntervalSince1970 * 1000).rounded(),
      completionHandler: completionHandler
    )
  }

  static func deliveredGroups() async -> [String] {
    let notifications = await UNUserNotificationCenter.current().deliveredNotifications()
    return notifications.compactMap { notification in
      guard
        let body = notification.request.content.userInfo["body"] as? [String: Any],
        let environmentId = body["environmentId"] as? String,
        let threadId = body["threadId"] as? String,
        body["updatedAt"] is String,
        let group = try? JSONSerialization.data(
          withJSONObject: [environmentId, threadId], options: .withoutEscapingSlashes
        )
      else { return nil }
      return String(decoding: group, as: UTF8.self)
    }
  }

  static func dismiss(
    environmentId: String, threadId: String, readThrough: Double,
    completionHandler: ((UIBackgroundFetchResult) -> Void)? = nil
  ) {
    Task { @MainActor in
      let center = UNUserNotificationCenter.current()
      let notifications = await center.deliveredNotifications()
      let identifiers = notifications.compactMap { notification -> String? in
        let request = notification.request
        guard
          let body = request.content.userInfo["body"] as? [String: Any],
          body["environmentId"] as? String == environmentId,
          body["threadId"] as? String == threadId,
          let updatedAt = body["updatedAt"] as? String,
          let date = try? timestamp.parse(updatedAt),
          (date.timeIntervalSince1970 * 1000).rounded() <= readThrough
        else { return nil }
        return request.identifier
      }
      if !identifiers.isEmpty {
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
      }
      completionHandler?(identifiers.isEmpty ? .noData : .newData)
    }
  }
}
