// The last word on the generated native projects (first in the plugins list: Expo runs the first one's changes last).
const fs = require("node:fs");
const path = require("node:path");
// (Expo's own CLI finds it from here; the script Xcode runs for the app's manifest doesn't.)
const {
  AndroidConfig,
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withStringsXml,
} = require(
  require.resolve("expo/config-plugins", {
    paths: [path.resolve(__dirname, "../../apps/mobile")],
  }),
);
const { DISPLAY_NAME } = require("../ids.ts");

/** Android's launcher shows `app_name`, which Expo takes from `name`: the shown name (fork/ids.ts), `name` the project's. */
function withLauncherName(config) {
  return withStringsXml(config, (cfg) => {
    cfg.modResults = AndroidConfig.Strings.setStringItem(
      [AndroidConfig.Resources.buildResourceItem({ name: "app_name", value: DISPLAY_NAME })],
      cfg.modResults,
    );
    return cfg;
  });
}

/** What only a developer's build talks to, and the app's own schemes as its links. */
function withoutDeveloperKeys(config) {
  return withInfoPlist(config, (cfg) => {
    delete cfg.modResults.NSBonjourServices;
    cfg.modResults.CFBundleURLTypes = [
      {
        CFBundleURLName: `${cfg.ios.bundleIdentifier}.links`,
        CFBundleURLSchemes: [].concat(cfg.scheme),
      },
    ];
    return cfg;
  });
}

/** TestFlight's builds are told by Apple's production service, whoever signs them: more than one plugin says otherwise. */
function withProductionPush(config) {
  if (config.extra?.appVariant !== "production") return config;
  return withEntitlementsPlist(config, (cfg) => {
    cfg.modResults["aps-environment"] = "production";
    return cfg;
  });
}

/** The share extension opens the app by one scheme: it reads a string, and Expo writes the list a config has. */
function withOneShareScheme(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const plist = path.join(
        cfg.modRequest.platformProjectRoot,
        "expo-sharing-extension",
        "Info.plist",
      );
      const list = /(<key>MainTargetUrlScheme<\/key>\s*)<array>[\s\S]*?<\/array>/;
      const text = fs.readFileSync(plist, "utf8");
      if (!list.test(text) && !/<key>MainTargetUrlScheme<\/key>\s*<string>/.test(text))
        throw new Error(`no MainTargetUrlScheme in ${plist}`);
      fs.writeFileSync(plist, text.replace(list, `$1<string>${[].concat(cfg.scheme)[0]}</string>`));
      return cfg;
    },
  ]);
}

/** Upstream's widgets and Live Activity draw T3's mark, which its withWidgetLogoAsset.cjs copies in; the I-beam takes its place. */
const WIDGET_MARK = ["ExpoWidgetsTarget", "Assets.xcassets", "T3Mark.imageset", "T3Mark.svg"];
function withWidgetMark(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const mark = path.join(cfg.modRequest.platformProjectRoot, ...WIDGET_MARK);
      if (fs.existsSync(mark)) fs.copyFileSync(path.join(__dirname, "icon", "widget.svg"), mark);
      return cfg;
    },
  ]);
}

module.exports = (config) => {
  const own = withLauncherName(withProductionPush(withoutDeveloperKeys(config)));
  return own.extra?.noGroup ? own : withWidgetMark(withOneShareScheme(own));
};
