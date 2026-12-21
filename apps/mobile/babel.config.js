const { precomputeMessages, lowerTaggedTemplates } = require("@generaltranslation/compiler/babel");
const babelBrandCopy = require("./plugins/babelBrandCopy.cjs");

module.exports = function (api) {
  api.cache(true);
  return {
    // GT's plugins run before the preset's compiler. The first hashes each message at build time,
    // which Hermes is slow to do on a phone. The second turns tagged templates into calls: React
    // Compiler skips a component that holds a tagged template with a value in it. The third
    // renames T3 Code to The Hub in what is left, on `Program` exit, so the hashes stay upstream's.
    plugins: [precomputeMessages, lowerTaggedTemplates, babelBrandCopy],
    presets: [["babel-preset-expo", { unstable_transformImportMeta: true }]],
  };
};
