import ReactNitroRuntime
import T3Platform
import UIKit

final class SceneDelegate: ReactNitroSceneDelegate {
  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    AppDelegate.markStartupPhase("Scene connecting")
    super.scene(scene, willConnectTo: session, options: connectionOptions)
    // Matches the launch screen, so nothing flashes white before the first screen draws.
    let background = UIColor(named: "LaunchBackground")
    window?.backgroundColor = background
    window?.rootViewController?.view.backgroundColor = background
    // A link that launched the app arrives here rather than in openURLContexts.
    for context in connectionOptions.urlContexts { T3AppEvents.shared.open(context.url) }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts { T3AppEvents.shared.open(context.url) }
  }
}
