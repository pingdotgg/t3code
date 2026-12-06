// Stands in for upstream's withShareExtensionDisplayName.cjs (fork/mobile/config.ts): the share sheet names the app by its
// share extension, which upstream names after `name`. It gets the name the home screen shows (fork/ids.ts); `name` stays
// the project's and the app's file's, which the builds go by.
const withShareExtensionDisplayName = require("../../apps/mobile/plugins/withShareExtensionDisplayName.cjs");
const { DISPLAY_NAME } = require("../ids.ts");

module.exports = (config) => ({
  ...withShareExtensionDisplayName({ ...config, name: DISPLAY_NAME }),
  name: config.name,
});
