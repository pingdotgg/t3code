const fs = require("node:fs");
const path = require("node:path");

const { withDangerousMod } = require("expo/config-plugins");

const MARKER = "# t3code: keep iroh's module map to its own header";
const NARROW_MODULE_MAP = `${MARKER}
    # React Native builds every pod that uses a Swift package into one shared folder. CocoaPods'
    # umbrella header claims that whole folder, so a second such pod (Clerk is the first) fails with
    # "umbrella already covers this directory". CocoaPods allows no custom module map here.
    iroh_targets = installer.pod_targets.select { |target| target.pod_name == 'T3Iroh' }
    raise "T3Code: the T3Iroh pod is missing" if iroh_targets.empty?
    iroh_targets.each do |target|
      contents = File.read(target.module_map_path)
      contents = contents.sub('umbrella header', 'header').sub(/^\\s*module \\* \\{ export \\* \\}\\n/, '')
      raise "T3Code: unexpected T3Iroh module map" if contents =~ /umbrella header|module \\*/ || contents !~ /^\\s*header "/
      File.write(target.module_map_path, contents)
    end
`;

module.exports = function withIosIrohModuleMap(config) {
  return withDangerousMod(config, [
    "ios",
    (nextConfig) => {
      const podfilePath = path.join(nextConfig.modRequest.platformProjectRoot, "Podfile");
      const podfile = fs.readFileSync(podfilePath, "utf8");
      if (podfile.includes(MARKER)) return nextConfig;

      const postInstallStart = "post_install do |installer|\n";
      if (!podfile.includes(postInstallStart)) {
        throw new Error("Unable to adjust the iroh module map: post_install is missing.");
      }
      // A replacer function, because `$` is special in a replacement string.
      fs.writeFileSync(
        podfilePath,
        podfile.replace(postInstallStart, () => `${postInstallStart}    ${NARROW_MODULE_MAP}`),
        "utf8",
      );
      return nextConfig;
    },
  ]);
};
