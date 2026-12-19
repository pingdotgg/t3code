import ExpoModulesCore
import UIKit

public final class T3BackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  // Keep the socket alive across brief app switches, then let iOS suspend instead of burning the full ~30 s budget.
  private static let graceDuration: DispatchTimeInterval = .seconds(6)

  private var task = UIBackgroundTaskIdentifier.invalid
  private var endWorkItem: DispatchWorkItem?

  public func applicationWillResignActive(_ application: UIApplication) {
    beginTaskIfNeeded(application)
  }

  public func applicationDidEnterBackground(_ application: UIApplication) {
    beginTaskIfNeeded(application)
    scheduleEnd(application)
  }

  public func applicationWillEnterForeground(_ application: UIApplication) {
    cancelScheduledEnd()
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    endTask(application)
  }

  private func beginTaskIfNeeded(_ application: UIApplication) {
    guard task == .invalid else { return }
    task = application.beginBackgroundTask(withName: "T3 connection grace") { [weak self] in
      self?.endTask(application)
    }
  }

  private func scheduleEnd(_ application: UIApplication) {
    cancelScheduledEnd()
    guard task != .invalid else { return }
    let workItem = DispatchWorkItem { [weak self] in
      self?.endTask(application)
    }
    endWorkItem = workItem
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.graceDuration, execute: workItem)
  }

  private func cancelScheduledEnd() {
    endWorkItem?.cancel()
    endWorkItem = nil
  }

  private func endTask(_ application: UIApplication) {
    cancelScheduledEnd()
    guard task != .invalid else { return }
    let current = task
    task = .invalid
    application.endBackgroundTask(current)
  }
}
