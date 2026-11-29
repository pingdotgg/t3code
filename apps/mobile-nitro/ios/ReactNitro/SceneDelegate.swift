import ReactNitroRuntime
import T3Platform
import UIKit

final class SceneDelegate: ReactNitroSceneDelegate {
  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    super.scene(scene, willConnectTo: session, options: connectionOptions)
    // A link that launched the app arrives here rather than in openURLContexts.
    for context in connectionOptions.urlContexts { T3AppEvents.shared.open(context.url) }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts { T3AppEvents.shared.open(context.url) }
  }
}
