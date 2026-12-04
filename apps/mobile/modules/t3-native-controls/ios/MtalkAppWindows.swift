import UIKit

/// mTalk: opens a route in a window of its own and records each window's route, which the app's
/// SceneDelegate (plugins/withMtalkSceneDelegate.cjs) reads back to open or restore that window.
/// The activity type and key are repeated there; it cannot import this module.
enum MtalkAppWindows {
  static let activityType = "com.markwai.mtalk.window"
  static let pathKey = "path"

  static func activity(path: String) -> NSUserActivity {
    let activity = NSUserActivity(activityType: activityType)
    activity.userInfo = [pathKey: path]
    activity.targetContentIdentifier = path
    activity.isEligibleForHandoff = false
    return activity
  }

  static func path(of scene: UIScene) -> String? {
    guard scene.userActivity?.activityType == activityType else { return nil }
    return scene.userActivity?.userInfo?[pathKey] as? String
  }

  /// The scene shows the route, or a page or query of it (a thread's terminal, its scroll target).
  /// React Navigation leaves characters such as ":" unescaped that a caller may have escaped.
  private static func shows(_ route: String, _ session: UISceneSession) -> Bool {
    let restored = session.stateRestorationActivity
    let recorded =
      session.scene.flatMap(path(of:))
      ?? (restored?.activityType == activityType ? restored?.userInfo?[pathKey] as? String : nil)
    guard let recorded else { return false }
    let shown = recorded.removingPercentEncoding ?? recorded
    let wanted = route.removingPercentEncoding ?? route
    return shown == wanted || shown.hasPrefix(wanted + "/") || shown.hasPrefix(wanted + "?")
  }

  /// UIKit saves this as the scene's restoration activity when the window goes to the background.
  @MainActor
  static func record(path: String?, in scene: UIScene?) {
    guard let scene else { return }
    guard let path, !path.isEmpty else {
      scene.userActivity = nil
      return
    }
    if Self.path(of: scene) == path { return }
    scene.userActivity = activity(path: path)
  }

  /// Another window already showing the route comes forward; otherwise a new window opens on it.
  @MainActor
  static func open(path: String, from requestingScene: UIScene?) -> String {
    let application = UIApplication.shared
    // Includes windows UIKit disconnected in the background; activating one reconnects it.
    if let shown = application.openSessions.first(where: {
      $0.scene !== requestingScene && shows(path, $0)
    }) {
      activate(UISceneSessionActivationRequest(session: shown))
      return "focused"
    }
    var request = UISceneSessionActivationRequest(role: .windowApplication)
    request.userActivity = activity(path: path)
    let options = UIScene.ActivationRequestOptions()
    options.requestingScene = requestingScene
    request.options = options
    activate(request)
    return "opened"
  }

  // UIKit reports only failures, such as an iPhone Duo folded onto its outer display.
  @MainActor
  private static func activate(_ request: UISceneSessionActivationRequest) {
    UIApplication.shared.activateSceneSession(for: request) { error in
      NSLog("[mTalk] window activation failed: %@", error.localizedDescription)
    }
  }
}
