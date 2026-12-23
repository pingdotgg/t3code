const path = require("node:path");

const HERMESC_DIRECTORIES = { darwin: "osx-bin", linux: "linux64-bin", win32: "win64-bin" };

/** The compiler has to match the engine, so it comes from the React Native that the app builds. */
function getHBCBinary() {
  const reactNative = path.dirname(require.resolve("react-native/package.json"));
  const compiler = path.dirname(
    require.resolve("hermes-compiler/package.json", { paths: [reactNative] }),
  );
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Babel config, no Effect runtime
  return path.join(compiler, "hermesc", HERMESC_DIRECTORIES[process.platform], "hermesc");
}

/**
 * Release builds compile worklets ahead of time. By default each one ships as source text, which the
 * UI thread parses and compiles just before the first screen appears.
 */
module.exports = function workletsBytecodePreset() {
  return {
    plugins: [["react-native-worklets/plugin", { hermesBytecode: true, getHBCBinary }]],
  };
};
