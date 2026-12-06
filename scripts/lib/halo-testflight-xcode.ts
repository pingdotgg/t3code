// @effect-diagnostics nodeBuiltinImport:off -- Resolve the exact Expo Xcode parser installed inside the staged checkout.
import * as NodeModule from "node:module";

interface XcodeTarget {
  readonly name: string;
  readonly buildConfigurationList: string;
  readonly buildPhases: readonly { readonly value: string }[];
}

interface XcodeBuildConfiguration {
  readonly name: string;
  readonly buildSettings: Record<string, string | undefined>;
}

interface XcodeProjectObjects {
  readonly PBXNativeTarget?: Record<string, XcodeTarget | string>;
  readonly PBXShellScriptBuildPhase?: Record<
    string,
    { name?: string; alwaysOutOfDate?: string | number }
  >;
  readonly XCConfigurationList?: Record<
    string,
    { buildConfigurations: readonly { value: string }[] }
  >;
  readonly XCBuildConfiguration?: Record<string, XcodeBuildConfiguration>;
}

interface XcodeProject {
  readonly hash: { readonly project: { readonly objects: XcodeProjectObjects } };
  readonly writeSync: () => string;
}

interface XcodeParser {
  readonly project: (file: string) => { readonly parseSync: () => XcodeProject };
}

export function makeXcodeProjectReader(mobileManifest: string) {
  const fromMobile = NodeModule.createRequire(mobileManifest);
  const fromExpo = NodeModule.createRequire(fromMobile.resolve("expo/config-plugins"));
  const fromPlugin = NodeModule.createRequire(fromExpo.resolve("@expo/config-plugins"));
  const parser: XcodeParser = fromPlugin("xcode");
  return (file: string) => parser.project(file).parseSync();
}

function findTarget(objects: XcodeProjectObjects, name: string): XcodeTarget {
  const target = Object.values(objects.PBXNativeTarget ?? {}).find(
    (entry): entry is XcodeTarget =>
      typeof entry !== "string" && entry.name.replaceAll('"', "") === name,
  );
  if (!target) throw new Error(`Missing Xcode target ${name}.`);
  return target;
}

function targetConfigurations(objects: XcodeProjectObjects, target: XcodeTarget) {
  const list = objects.XCConfigurationList?.[target.buildConfigurationList];
  if (!list || list.buildConfigurations.length === 0) {
    throw new Error(`Missing build configurations for ${target.name}.`);
  }
  return list.buildConfigurations.map(({ value }) => {
    const config = objects.XCBuildConfiguration?.[value];
    if (!config?.buildSettings) throw new Error(`Missing build settings for ${target.name}.`);
    return config;
  });
}

export function haloReleaseBuildSettings<
  T extends { readonly target: string; readonly id: string },
>(project: XcodeProject, targets: readonly T[]) {
  const objects = project.hash.project.objects;
  const app = findTarget(objects, "Halo");
  const phases = app.buildPhases.map(({ value }) => objects.PBXShellScriptBuildPhase?.[value]);
  if (
    !phases.some(
      (phase) =>
        phase?.name?.replaceAll('"', "") === "Bundle React Native code and images" &&
        String(phase.alwaysOutOfDate) === "1",
    )
  ) {
    throw new Error("The generated Halo project must always rebuild the app JS bundle.");
  }
  return targets.map((entry) => {
    const { target, id } = entry;
    const release = targetConfigurations(objects, findTarget(objects, target)).find(
      ({ name }) => name === "Release",
    );
    if (release?.buildSettings.PRODUCT_BUNDLE_IDENTIFIER?.replaceAll('"', "") !== id) {
      throw new Error(`Wrong Release bundle identifier for ${target}.`);
    }
    return { target: entry, settings: release.buildSettings };
  });
}

export function configureHaloReleaseSigning(
  project: XcodeProject,
  targets: readonly { readonly target: string; readonly id: string; readonly profile: string }[],
  {
    team,
    certificate,
    version,
    build,
  }: Readonly<{ team: string; certificate: string; version: string; build: string }>,
): string {
  for (const {
    target: { profile },
    settings,
  } of haloReleaseBuildSettings(project, targets)) {
    const profileSpecifier = JSON.stringify(profile);
    Object.assign(settings, {
      CODE_SIGN_STYLE: "Manual",
      CODE_SIGN_IDENTITY: certificate,
      '"CODE_SIGN_IDENTITY[sdk=iphoneos*]"': certificate,
      DEVELOPMENT_TEAM: team,
      PROVISIONING_PROFILE_SPECIFIER: profileSpecifier,
      '"PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]"': profileSpecifier,
      MARKETING_VERSION: version,
      CURRENT_PROJECT_VERSION: build,
    });
    delete settings.PROVISIONING_PROFILE;
  }
  return project.writeSync();
}

export function assertHaloPodsProject(project: XcodeProject): void {
  const objects = project.hash.project.objects;
  const updates = findTarget(objects, "EXUpdates");
  const resources = updates.buildPhases.some(({ value }) =>
    objects.PBXShellScriptBuildPhase?.[value]?.name?.includes("Generate updates resources"),
  );
  const release = targetConfigurations(objects, updates).find(({ name }) => name === "Release");
  if (!resources || release?.buildSettings.SKIP_BUNDLING !== "YES") {
    throw new Error("The Pods project is missing the local Halo TestFlight Expo updates setting.");
  }
  const widgets = findTarget(objects, "ExpoWidgets");
  if (
    !widgets.buildPhases.some(({ value }) => {
      const phase = objects.PBXShellScriptBuildPhase?.[value];
      return (
        phase?.name?.includes("Build ExpoWidgets Bundle") && String(phase.alwaysOutOfDate) === "1"
      );
    })
  ) {
    throw new Error("The Pods project must always rebuild the Expo widget bundles.");
  }
}
