const fs = require("fs");
const path = require("path");
const { withDangerousMod, withInfoPlist } = require("expo/config-plugins");

// mTalk: a window opened on a route ("Open in New Window") or restored after relaunch starts on
// that route. Expo's scene delegate hands every scene's activities to one app-wide forwarder,
// which JS hears in whichever window was used last, so the route reaches the new window's React
// root as initial props instead. Keep the activity type and key in step with MtalkAppWindows.swift.
const ACTIVITY_TYPE = "com.markwai.mtalk.window";

const SCENE_DELEGATE = `internal import Expo
import UIKit

@objc(SceneDelegate)
class SceneDelegate: ExpoAppSceneDelegate {
  private static let windowActivityType = "${ACTIVITY_TYPE}"
  private var windowProperties: [AnyHashable: Any]?

  override var initialProperties: [AnyHashable: Any]? {
    windowProperties
  }

  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    let opened = connectionOptions.userActivities.first {
      $0.activityType == Self.windowActivityType
    }
    if let path = Self.path(of: opened) {
      windowProperties = ["windowPath": path, "windowPathSource": "open"]
    } else if let path = Self.path(of: session.stateRestorationActivity) {
      windowProperties = ["windowPath": path, "windowPathSource": "restore"]
    }
    super.scene(scene, willConnectTo: session, options: connectionOptions)
  }

  // The window's React root keeps its route on the scene (T3WindowStateView). Until it has, a
  // restored window still has the route it was restored with.
  @objc(stateRestorationActivityForScene:)
  func stateRestorationActivity(for scene: UIScene) -> NSUserActivity? {
    if scene.userActivity?.activityType == Self.windowActivityType { return scene.userActivity }
    return scene.session.stateRestorationActivity
  }

  private static func path(of activity: NSUserActivity?) -> String? {
    guard activity?.activityType == windowActivityType else { return nil }
    return activity?.userInfo?["path"] as? String
  }
}
`;

const STOCK_MARKER = "// Extension point for config plugins.";

function withSceneDelegateSource(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const file = path.join(
        cfg.modRequest.platformProjectRoot,
        cfg.modRequest.projectName,
        "SceneDelegate.swift",
      );
      const current = fs.readFileSync(file, "utf8");
      if (current !== SCENE_DELEGATE && !current.includes(STOCK_MARKER)) {
        throw new Error(
          `withMtalkSceneDelegate: ${file} is not Expo's stock template; merge by hand.`,
        );
      }
      fs.writeFileSync(file, SCENE_DELEGATE);
      return cfg;
    },
  ]);
}

function withWindowActivityType(config) {
  return withInfoPlist(config, (cfg) => {
    const types = cfg.modResults.NSUserActivityTypes ?? [];
    if (!types.includes(ACTIVITY_TYPE)) {
      cfg.modResults.NSUserActivityTypes = [...types, ACTIVITY_TYPE];
    }
    return cfg;
  });
}

module.exports = function withMtalkSceneDelegate(config) {
  return withWindowActivityType(withSceneDelegateSource(config));
};
