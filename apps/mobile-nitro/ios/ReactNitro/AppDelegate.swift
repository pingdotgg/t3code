import ReactNitroApp
import ReactNitroDev
import ReactNitroRuntime
import UIKit

@main
final class AppDelegate: ReactNitroAppDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    reactNitroRegisterAppModules()
    registerDevLoader()
    // apps/mobile's header title: 18 pt heavy (glass-header-options.ts).
    UINavigationBar.appearance().titleTextAttributes = [
      .font: UIFont.systemFont(ofSize: 18, weight: .heavy)
    ]
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
