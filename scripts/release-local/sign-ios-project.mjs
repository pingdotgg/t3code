// Switches every target's Release configuration in the prebuilt iOS project to manual
// App Store signing. Usage: node sign-ios-project.mjs <project.pbxproj> <profiles.json> <team-id>
// profiles.json maps each bundle ID to the name of its installed App Store profile.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const [pbxprojPath, profilesPath, teamId] = process.argv.slice(2);
const profiles = JSON.parse(NodeFS.readFileSync(profilesPath, "utf8"));

// `xcode` is what Expo's own config plugins edit projects with.
const fromMobile = NodeModule.createRequire(NodePath.resolve(pbxprojPath, "../../../package.json"));
const fromExpo = NodeModule.createRequire(fromMobile.resolve("expo/package.json"));
const xcode = fromExpo(
  fromExpo.resolve("xcode", { paths: [fromExpo.resolve("@expo/config-plugins")] }),
);

const project = xcode.project(pbxprojPath).parseSync();
const targets = project.pbxNativeTargetSection();
const configurations = project.pbxXCBuildConfigurationSection();
const unquote = (value) => String(value ?? "").replace(/^"(.*)"$/, "$1");

const signed = [];
for (const [key, target] of Object.entries(targets)) {
  if (key.endsWith("_comment")) continue;
  const list = project.pbxXCConfigurationList()[target.buildConfigurationList];
  for (const { value, comment } of list.buildConfigurations) {
    if (comment !== "Release") continue;
    const settings = configurations[value].buildSettings;
    const bundleId = unquote(settings.PRODUCT_BUNDLE_IDENTIFIER);
    const profile = profiles[bundleId];
    if (!profile) throw new Error(`No App Store profile for target ${target.name} (${bundleId})`);
    settings.CODE_SIGN_STYLE = "Manual";
    settings.DEVELOPMENT_TEAM = teamId;
    settings.CODE_SIGN_IDENTITY = '"Apple Distribution"';
    settings['"CODE_SIGN_IDENTITY[sdk=iphoneos*]"'] = '"Apple Distribution"';
    settings.PROVISIONING_PROFILE_SPECIFIER = `"${profile}"`;
    signed.push(`${target.name} -> ${profile}`);
  }
}
NodeFS.writeFileSync(pbxprojPath, project.writeSync());
console.log(signed.join("\n"));
