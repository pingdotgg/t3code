import UIKit

/// Asks iOS for time to finish sending when the app is left, like apps/mobile's T3BackgroundGraceSubscriber.
/// UIKit skips the app delegate's active/inactive methods in a scene-based app, so this observes notifications.
enum T3BackgroundGrace {
  private static var task = UIBackgroundTaskIdentifier.invalid

  static func install() {
    let center = NotificationCenter.default
    center.addObserver(
      forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
    ) { _ in
      MainActor.assumeIsolated { begin() }
    }
    center.addObserver(
      forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { _ in
      MainActor.assumeIsolated { end() }
    }
  }

  private static func begin() {
    guard task == .invalid else { return }
    task = UIApplication.shared.beginBackgroundTask(withName: "T3 connection grace") {
      MainActor.assumeIsolated { end() }
    }
  }

  private static func end() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
