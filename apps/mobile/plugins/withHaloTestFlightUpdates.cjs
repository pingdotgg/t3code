const MARKER = "# Halo local TestFlight: skip the disabled updates manifest";
const POST_INSTALL = /^([ \t]*)post_install do \|installer\|[ \t]*$/m;

/** @param {string} contents */
function configureTestFlightUpdatesPodfile(contents) {
  if (contents.includes(MARKER)) return contents;
  if (!POST_INSTALL.test(contents)) {
    throw new Error("The generated Halo Podfile is missing its CocoaPods post_install hook.");
  }
  return contents.replace(
    POST_INSTALL,
    (line, indent) => `${line}
${indent}  ${MARKER}
${indent}  updates_target = installer.pods_project.targets.find { |target| target.name == "EXUpdates" }
${indent}  unless updates_target&.shell_script_build_phases&.any? { |phase| phase.name&.include?("Generate updates resources") }
${indent}    raise "Halo TestFlight could not find the Expo updates resources phase"
${indent}  end
${indent}  updates_target.build_configurations.each { |configuration| configuration.build_settings["SKIP_BUNDLING"] = "YES" }`,
  );
}

/** @type {import("expo/config-plugins").ConfigPlugin} */
function withHaloTestFlightUpdates(config) {
  if (config.updates?.enabled !== false) {
    throw new Error("The Halo TestFlight updates mod requires Expo updates to be disabled.");
  }
  const { withPodfile } = require("expo/config-plugins");
  return withPodfile(config, (nextConfig) => {
    nextConfig.modResults.contents = configureTestFlightUpdatesPodfile(
      nextConfig.modResults.contents,
    );
    return nextConfig;
  });
}

module.exports = Object.assign(withHaloTestFlightUpdates, { configureTestFlightUpdatesPodfile });
