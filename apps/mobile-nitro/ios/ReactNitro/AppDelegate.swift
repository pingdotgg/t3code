import ReactNitroApp
import ReactNitroDev
import ReactNitroRuntime
import T3Platform
import UIKit

@main
final class AppDelegate: ReactNitroAppDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    reactNitroRegisterAppModules()
    registerDevLoader()
    T3AppEvents.shared.install()
    // apps/mobile's header title: 18 pt heavy (glass-header-options.ts).
    UINavigationBar.appearance().titleTextAttributes = [
      .font: UIFont.systemFont(ofSize: 18, weight: .heavy)
    ]
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func application(
    _ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    T3AppEvents.shared.didRegisterForRemoteNotifications(deviceToken: deviceToken)
  }

  func application(
    _ application: UIApplication,
    didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    T3AppEvents.shared.didFailToRegisterForRemoteNotifications(error: error)
  }
}
