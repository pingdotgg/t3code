const path = require("node:path");

/**
 * blobatar's animated entry ships worklets precompiled by react-native-worklets 0.5, whose object
 * `__closure` our Reanimated spreads as an array ("iterator method is not callable"). Its shipped
 * source, compiled by this app's own worklets plugin, matches the runtime we have.
 */
function withKinMetro(config) {
  const blobatarAnimatedSource = path.join(
    path.dirname(require.resolve("@blobatar/react-native/package.json", { paths: [__dirname] })),
    "src",
    "animated.tsx",
  );
  const resolveRequest = config.resolver.resolveRequest;
  config.resolver.resolveRequest = (context, moduleName, platform) =>
    moduleName === "@blobatar/react-native/animated"
      ? { type: "sourceFile", filePath: blobatarAnimatedSource }
      : (resolveRequest ?? context.resolveRequest)(context, moduleName, platform);
}

module.exports = { withKinMetro };
