import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compileModsAsync } from "expo/config-plugins";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import withAndroidLocalBuildLimits from "./withAndroidLocalBuildLimits.cjs";

const { localBuildJobs } = withAndroidLocalBuildLimits;
const projectRoots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

// Trimmed from the root build.gradle that `expo prebuild` generates.
const BUILD_GRADLE = `buildscript {}

apply plugin: "expo-root-project"
apply plugin: "com.facebook.react.rootproject"
`;

async function prebuild(files = { buildGradle: BUILD_GRADLE, properties: "a=b\n" }) {
  const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "build-limits-"));
  projectRoots.push(projectRoot);
  const android = NodePath.join(projectRoot, "android");
  NodeFS.mkdirSync(android);
  NodeFS.writeFileSync(NodePath.join(android, "build.gradle"), files.buildGradle);
  NodeFS.writeFileSync(NodePath.join(android, "gradle.properties"), files.properties);
  await compileModsAsync(withAndroidLocalBuildLimits({ name: "T3 Code", slug: "t3code" }), {
    projectRoot,
    platforms: ["android"],
  });
  return {
    buildGradle: NodeFS.readFileSync(NodePath.join(android, "build.gradle"), "utf8"),
    properties: NodeFS.readFileSync(NodePath.join(android, "gradle.properties"), "utf8"),
  };
}

describe("withAndroidLocalBuildLimits", () => {
  it("limits local builds and leaves CI and EAS at Gradle's defaults", () => {
    expect(localBuildJobs({})).toBe(4);
    expect(localBuildJobs({ CI: "1" })).toBe(4);
    expect(localBuildJobs({ GITHUB_ACTIONS: "true" })).toBe(0);
    expect(localBuildJobs({ EAS_BUILD: "true" })).toBe(0);
    expect(localBuildJobs({ GITHUB_ACTIONS: "true", T3_ANDROID_BUILD_JOBS: "6" })).toBe(6);
    expect(localBuildJobs({ T3_ANDROID_BUILD_JOBS: "0" })).toBe(0);
    expect(() => localBuildJobs({ T3_ANDROID_BUILD_JOBS: "many" })).toThrow(/whole number/);
  });

  it("writes the limit into the generated project once", async () => {
    vi.stubEnv("T3_ANDROID_BUILD_JOBS", "3");
    const once = await prebuild();

    expect(once.properties).toContain("org.gradle.workers.max=3\nt3.nativeBuildJobs=3");
    expect(once.buildGradle).toContain('"-DCMAKE_JOB_POOLS=t3_native=${t3NativeBuildJobs}"');
    expect(once.buildGradle).toContain("maxParallelUsages = 1");
    // React Native's root plugin evaluates :app, so the hooks must come first.
    expect(once.buildGradle.indexOf("t3NativeBuildLease")).toBeLessThan(
      once.buildGradle.indexOf('apply plugin: "expo-root-project"'),
    );
    expect(await prebuild(once)).toEqual(once);
  });

  it("removes generated limits on opt-out without clearing a custom Gradle worker count", async () => {
    vi.stubEnv("T3_ANDROID_BUILD_JOBS", "4");
    const limited = await prebuild();
    vi.stubEnv("T3_ANDROID_BUILD_JOBS", "0");
    const { properties } = await prebuild(limited);

    expect(properties).not.toContain("org.gradle.workers.max");
    expect(properties).not.toContain("t3.nativeBuildJobs");
    const custom = await prebuild({
      ...limited,
      properties: limited.properties.replace(
        "org.gradle.workers.max=4",
        "org.gradle.workers.max=2",
      ),
    });
    expect(custom.properties).toContain("org.gradle.workers.max=2");
    expect(custom.properties).not.toContain("t3.nativeBuildJobs");
  });
});
