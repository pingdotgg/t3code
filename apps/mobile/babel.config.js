const { precomputeMessages, lowerTaggedTemplates } = require("@generaltranslation/compiler/babel");
const workletsBytecode = require("./scripts/babel-worklets-bytecode.cjs");

module.exports = function (api) {
  api.cache(true);
  return {
    // GT's plugins run before the preset's compiler. The first hashes each message at build time,
    // which Hermes is slow to do on a phone. The second turns tagged templates into calls: React
    // Compiler skips a component that holds a tagged template with a value in it.
    plugins: [precomputeMessages, lowerTaggedTemplates],
    // Presets run last to first, so worklets still transform after Expo's own plugins.
    presets: [
      [workletsBytecode],
      [
        "babel-preset-expo",
        { unstable_transformImportMeta: true, worklets: false, reanimated: false },
      ],
    ],
  };
};
