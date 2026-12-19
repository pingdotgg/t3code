"use strict";

// Adds the Apple Watch app (apps/mobile/watch) as the T3Watch target and embeds it
// in the iPhone app. Swift sources are referenced in place; only variant-specific
// files (Info.plist with versions and companion id, app icon) are generated into
// ios/T3Watch, as expo-widgets does, so EAS versions both targets the same way.

const path = require("path");
const fs = require("fs");
const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const TARGET_NAME = "T3Watch";
const SOURCE_DIR = "watch";
const GENERATED_DIR = TARGET_NAME;
const EMBED_PHASE_NAME = "Embed Watch Content";
const WATCHOS_DEPLOYMENT_TARGET = "10.0";

const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;

function versions(config) {
  return {
    marketingVersion: config.ios?.version ?? config.version ?? "1.0",
    buildNumber: config.ios?.buildNumber ?? "1",
  };
}

function infoPlist({ displayName, companionBundleIdentifier, marketingVersion, buildNumber }) {
  const escape = (value) =>
    String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDisplayName</key>
	<string>${escape(displayName)}</string>
	<key>CFBundleShortVersionString</key>
	<string>${escape(marketingVersion)}</string>
	<key>CFBundleVersion</key>
	<string>${escape(buildNumber)}</string>
	<key>WKApplication</key>
	<true/>
	<key>WKCompanionAppBundleIdentifier</key>
	<string>${escape(companionBundleIdentifier)}</string>
</dict>
</plist>
`;
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function withGeneratedFiles(config, props) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const { projectRoot, platformProjectRoot } = cfg.modRequest;
      const targetDir = path.join(platformProjectRoot, GENERATED_DIR);
      const catalogDir = path.join(targetDir, "Assets.xcassets");
      const iconSetDir = path.join(catalogDir, "AppIcon.appiconset");
      fs.mkdirSync(iconSetDir, { recursive: true });
      fs.writeFileSync(
        path.join(targetDir, "Info.plist"),
        infoPlist({
          displayName: props.displayName,
          companionBundleIdentifier: cfg.ios.bundleIdentifier,
          ...versions(cfg),
        }),
      );
      fs.writeFileSync(
        path.join(catalogDir, "Contents.json"),
        json({ info: { author: "expo", version: 1 } }),
      );
      fs.writeFileSync(
        path.join(iconSetDir, "Contents.json"),
        json({
          images: [
            { filename: "AppIcon.png", idiom: "universal", platform: "watchos", size: "1024x1024" },
          ],
          info: { author: "expo", version: 1 },
        }),
      );
      fs.copyFileSync(path.resolve(projectRoot, props.icon), path.join(iconSetDir, "AppIcon.png"));
      return cfg;
    },
  ]);
}

function swiftSources(projectRoot) {
  return fs
    .readdirSync(path.join(projectRoot, SOURCE_DIR))
    .filter((file) => file.endsWith(".swift"))
    .sort();
}

function buildSettings({ bundleIdentifier, appleTeamId, marketingVersion, buildNumber }, debug) {
  return {
    ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
    CODE_SIGN_STYLE: "Automatic",
    CURRENT_PROJECT_VERSION: quote(buildNumber),
    ...(appleTeamId ? { DEVELOPMENT_TEAM: appleTeamId } : {}),
    ENABLE_PREVIEWS: "YES",
    GENERATE_INFOPLIST_FILE: "YES",
    INFOPLIST_FILE: quote(`${GENERATED_DIR}/Info.plist`),
    INFOPLIST_KEY_UISupportedInterfaceOrientations: quote(
      "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown",
    ),
    LD_RUNPATH_SEARCH_PATHS: quote("$(inherited) @executable_path/Frameworks"),
    MARKETING_VERSION: quote(marketingVersion),
    PRODUCT_BUNDLE_IDENTIFIER: quote(bundleIdentifier),
    PRODUCT_NAME: quote("$(TARGET_NAME)"),
    SDKROOT: "watchos",
    SKIP_INSTALL: "YES",
    SWIFT_VERSION: "5.0",
    TARGETED_DEVICE_FAMILY: "4",
    WATCHOS_DEPLOYMENT_TARGET: quote(WATCHOS_DEPLOYMENT_TARGET),
    ...(debug
      ? {
          DEBUG_INFORMATION_FORMAT: "dwarf",
          SWIFT_ACTIVE_COMPILATION_CONDITIONS: "DEBUG",
          SWIFT_OPTIMIZATION_LEVEL: quote("-Onone"),
        }
      : {
          DEBUG_INFORMATION_FORMAT: quote("dwarf-with-dsym"),
          SWIFT_COMPILATION_MODE: "wholemodule",
        }),
  };
}

/** Adds an object with its comment entry, the shape the xcode writer expects. */
function addObject(proj, section, object, comment) {
  const objects = proj.hash.project.objects;
  objects[section] ??= {};
  const uuid = proj.generateUuid();
  objects[section][uuid] = object;
  objects[section][`${uuid}_comment`] = comment;
  return uuid;
}

function addFileReference(proj, fields, comment) {
  return addObject(proj, "PBXFileReference", { isa: "PBXFileReference", ...fields }, comment);
}

function addBuildFile(proj, fileRef, name, phaseName, settings) {
  return addObject(
    proj,
    "PBXBuildFile",
    { isa: "PBXBuildFile", fileRef, fileRef_comment: name, ...(settings ? { settings } : {}) },
    `${name} in ${phaseName}`,
  );
}

function addBuildPhase(proj, isa, name, files, extra = {}) {
  return addObject(
    proj,
    isa,
    {
      isa,
      buildActionMask: 2147483647,
      files: files.map(({ uuid, comment }) => ({ value: uuid, comment })),
      runOnlyForDeploymentPostprocessing: 0,
      ...extra,
    },
    name,
  );
}

/**
 * Adds the watch app target and embeds it in the first (iPhone app) target.
 * Idempotent: a project that already has the target is left alone.
 *
 * @param {import('xcode').XcodeProject} proj
 */
function addWatchAppTarget(proj, props) {
  if (proj.pbxTargetByName(TARGET_NAME)) return false;

  const objects = proj.hash.project.objects;
  const project = proj.getFirstProject().firstProject;
  const mainTargetUuid = proj.getFirstTarget().uuid;
  const mainTarget = proj.pbxNativeTargetSection()[mainTargetUuid];

  // Files: Swift sources in place, generated Info.plist and assets.
  const sources = props.sources.map((file) => ({
    name: file,
    ref: addFileReference(
      proj,
      { lastKnownFileType: "sourcecode.swift", path: quote(file), sourceTree: quote("<group>") },
      file,
    ),
  }));
  const infoPlistRef = addFileReference(
    proj,
    {
      lastKnownFileType: "text.plist.xml",
      name: "Info.plist",
      path: quote(`${GENERATED_DIR}/Info.plist`),
      sourceTree: "SOURCE_ROOT",
    },
    "Info.plist",
  );
  const assetsRef = addFileReference(
    proj,
    {
      lastKnownFileType: "folder.assetcatalog",
      name: "Assets.xcassets",
      path: quote(`${GENERATED_DIR}/Assets.xcassets`),
      sourceTree: "SOURCE_ROOT",
    },
    "Assets.xcassets",
  );
  const productName = `${TARGET_NAME}.app`;
  const productRef = addFileReference(
    proj,
    {
      explicitFileType: "wrapper.application",
      includeInIndex: 0,
      path: quote(productName),
      sourceTree: "BUILT_PRODUCTS_DIR",
    },
    productName,
  );

  const groupUuid = addObject(
    proj,
    "PBXGroup",
    {
      isa: "PBXGroup",
      children: [
        ...sources.map(({ ref, name }) => ({ value: ref, comment: name })),
        { value: infoPlistRef, comment: "Info.plist" },
        { value: assetsRef, comment: "Assets.xcassets" },
      ],
      name: TARGET_NAME,
      path: quote(`../${SOURCE_DIR}`),
      sourceTree: quote("<group>"),
    },
    TARGET_NAME,
  );
  const mainGroup = objects.PBXGroup[project.mainGroup];
  mainGroup.children.push({ value: groupUuid, comment: TARGET_NAME });
  const productsGroup = objects.PBXGroup[project.productRefGroup];
  productsGroup?.children.push({ value: productRef, comment: productName });

  // Watch target phases.
  const sourcesPhase = addBuildPhase(
    proj,
    "PBXSourcesBuildPhase",
    "Sources",
    sources.map(({ ref, name }) => ({
      uuid: addBuildFile(proj, ref, name, "Sources"),
      comment: `${name} in Sources`,
    })),
  );
  const resourcesPhase = addBuildPhase(proj, "PBXResourcesBuildPhase", "Resources", [
    {
      uuid: addBuildFile(proj, assetsRef, "Assets.xcassets", "Resources"),
      comment: "Assets.xcassets in Resources",
    },
  ]);
  const frameworksPhase = addBuildPhase(proj, "PBXFrameworksBuildPhase", "Frameworks", []);

  const configurations = ["Debug", "Release"].map((name) => ({
    name,
    uuid: addObject(
      proj,
      "XCBuildConfiguration",
      { isa: "XCBuildConfiguration", buildSettings: buildSettings(props, name === "Debug"), name },
      name,
    ),
  }));
  const configurationList = addObject(
    proj,
    "XCConfigurationList",
    {
      isa: "XCConfigurationList",
      buildConfigurations: configurations.map(({ uuid, name }) => ({ value: uuid, comment: name })),
      defaultConfigurationIsVisible: 0,
      defaultConfigurationName: "Release",
    },
    `Build configuration list for PBXNativeTarget "${TARGET_NAME}"`,
  );

  const targetUuid = addObject(
    proj,
    "PBXNativeTarget",
    {
      isa: "PBXNativeTarget",
      buildConfigurationList: configurationList,
      buildConfigurationList_comment: `Build configuration list for PBXNativeTarget "${TARGET_NAME}"`,
      buildPhases: [
        { value: sourcesPhase, comment: "Sources" },
        { value: frameworksPhase, comment: "Frameworks" },
        { value: resourcesPhase, comment: "Resources" },
      ],
      buildRules: [],
      dependencies: [],
      name: TARGET_NAME,
      productName: TARGET_NAME,
      productReference: productRef,
      productReference_comment: productName,
      productType: quote("com.apple.product-type.application"),
    },
    TARGET_NAME,
  );
  project.targets.push({ value: targetUuid, comment: TARGET_NAME });
  project.attributes.TargetAttributes ??= {};
  project.attributes.TargetAttributes[targetUuid] = { CreatedOnToolsVersion: "16.0" };

  // The iPhone app builds the watch app first and embeds it under Watch/.
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};
  proj.addTargetDependency(mainTargetUuid, [targetUuid]);
  const embedPhase = addBuildPhase(
    proj,
    "PBXCopyFilesBuildPhase",
    EMBED_PHASE_NAME,
    [
      {
        uuid: addBuildFile(proj, productRef, productName, EMBED_PHASE_NAME, {
          ATTRIBUTES: ["RemoveHeadersOnCopy"],
        }),
        comment: `${productName} in ${EMBED_PHASE_NAME}`,
      },
    ],
    {
      dstPath: quote("$(CONTENTS_FOLDER_PATH)/Watch"),
      dstSubfolderSpec: 16,
      name: quote(EMBED_PHASE_NAME),
    },
  );
  mainTarget.buildPhases.push({ value: embedPhase, comment: EMBED_PHASE_NAME });
  return true;
}

function withWatchTarget(config, props) {
  return withXcodeProject(config, (cfg) => {
    addWatchAppTarget(cfg.modResults, {
      bundleIdentifier: props.bundleIdentifier,
      appleTeamId: cfg.ios?.appleTeamId,
      sources: swiftSources(cfg.modRequest.projectRoot),
      ...versions(cfg),
    });
    return cfg;
  });
}

// EAS managed credentials provision every target it is told about.
function withEasTarget(config, props) {
  const ios = config.extra?.eas?.build?.experimental?.ios ?? {};
  const appExtensions = (ios.appExtensions ?? []).filter(
    (extension) => extension.targetName !== TARGET_NAME,
  );
  config.extra = {
    ...config.extra,
    eas: {
      ...config.extra?.eas,
      build: {
        ...config.extra?.eas?.build,
        experimental: {
          ...config.extra?.eas?.build?.experimental,
          ios: {
            ...ios,
            appExtensions: [
              ...appExtensions,
              { targetName: TARGET_NAME, bundleIdentifier: props.bundleIdentifier },
            ],
          },
        },
      },
    },
  };
  return config;
}

/**
 * @param {import('expo/config').ExpoConfig} config
 * @param {{ bundleIdentifier: string, displayName: string, icon: string }} props
 */
module.exports = function withWatchApp(config, props) {
  return withEasTarget(withWatchTarget(withGeneratedFiles(config, props), props), props);
};
