const { withGradleProperties, withProjectBuildGradle } = require("expo/config-plugins");

// Local machines run other work beside the build. CI and EAS runners keep Gradle's defaults.
const DEFAULT_LOCAL_JOBS = 4;
const JOBS_PROPERTY = "t3.nativeBuildJobs";
const MARKER = "// t3: local native build limits";
const ROOT_PLUGIN = 'apply plugin: "expo-root-project"';

/** T3_ANDROID_BUILD_JOBS=<n> sets the limit anywhere, 0 removes it; unset limits only local builds. */
/** @param {Record<string, string | undefined>} environment */
function localBuildJobs(environment = process.env) {
  const requested = environment.T3_ANDROID_BUILD_JOBS?.trim();
  if (requested) {
    const jobs = Number(requested);
    if (!Number.isSafeInteger(jobs) || jobs < 0)
      throw new Error(`T3_ANDROID_BUILD_JOBS must be a whole number, not "${requested}".`);
    return jobs;
  }
  if (environment.GITHUB_ACTIONS === "true" || environment.EAS_BUILD === "true") return 0;
  return DEFAULT_LOCAL_JOBS;
}

// AGP runs Ninja once per module and ABI with no -j, so Ninja starts cores + 2 jobs each, and
// Gradle runs several modules at once. One shared lease runs one module's CMake at a time, and a
// CMake job pool caps that module's Ninja, so native jobs never exceed the limit in total.
const ROOT_BUILD_GRADLE = `${MARKER}
abstract class T3NativeBuildLease implements org.gradle.api.services.BuildService<org.gradle.api.services.BuildServiceParameters.None> {}
def t3NativeBuildJobs = (findProperty("${JOBS_PROPERTY}") ?: "0").toString().toInteger()
if (t3NativeBuildJobs > 0) {
  def t3NativeBuildLease = gradle.sharedServices.registerIfAbsent("t3NativeBuildLease", T3NativeBuildLease) {
    maxParallelUsages = 1
  }
  subprojects { project ->
    def limit = {
      project.androidComponents.finalizeDsl { android ->
        android.defaultConfig.externalNativeBuild.cmake.arguments(
          "-DCMAKE_JOB_POOLS=t3_native=\${t3NativeBuildJobs}",
          "-DCMAKE_JOB_POOL_COMPILE=t3_native",
          "-DCMAKE_JOB_POOL_LINK=t3_native"
        )
      }
      project.tasks.matching { it.name.startsWith("configureCMake") || it.name.startsWith("buildCMake") }
        .configureEach { usesService(t3NativeBuildLease) }
    }
    project.plugins.withId("com.android.application", limit)
    project.plugins.withId("com.android.library", limit)
  }
}
`;

function setProperty(properties, key, value) {
  const index = properties.findIndex((item) => item.type === "property" && item.key === key);
  const property = { type: "property", key, value: String(value) };
  if (index === -1) properties.push(property);
  else properties[index] = property;
}

/**
 * Caps Gradle workers and native compile jobs in the generated project, for prebuild and direct Gradle runs.
 * @param {import("expo/config").ExpoConfig} config
 */
function withAndroidLocalBuildLimits(config) {
  const jobs = localBuildJobs();
  config = withProjectBuildGradle(config, (nextConfig) => {
    const { contents } = nextConfig.modResults;
    if (contents.includes(MARKER)) return nextConfig;
    // React Native's root plugin evaluates :app right away, so hooks must be in place before it.
    const index = contents.indexOf(ROOT_PLUGIN);
    if (index === -1)
      throw new Error(`withAndroidLocalBuildLimits: android/build.gradle has no ${ROOT_PLUGIN}.`);
    nextConfig.modResults.contents = `${contents.slice(0, index)}${ROOT_BUILD_GRADLE}\n${contents.slice(index)}`;
    return nextConfig;
  });
  return withGradleProperties(config, (nextConfig) => {
    const properties = nextConfig.modResults;
    if (jobs > 0) {
      setProperty(properties, "org.gradle.workers.max", jobs);
      setProperty(properties, JOBS_PROPERTY, jobs);
      return nextConfig;
    }
    const previous = properties.find(
      (item) => item.type === "property" && item.key === JOBS_PROPERTY,
    );
    if (!previous) return nextConfig;
    nextConfig.modResults = properties.filter((item) => {
      if (item.type !== "property") return true;
      if (item.key === JOBS_PROPERTY) return false;
      return item.key !== "org.gradle.workers.max" || item.value !== previous.value;
    });
    return nextConfig;
  });
}

module.exports = Object.assign(withAndroidLocalBuildLimits, { localBuildJobs });
