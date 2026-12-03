// What the phone's bundle is built with besides upstream's Metro config (fork/mobile/prepare.mjs puts it there in a copy
// that is built): the wording, and stand-ins for the packages of T3's services the fork never uses (its account service,
// Expo's updates, observation and push service).
const path = require("node:path");

const STAND_INS = {
  "@clerk/expo": "clerk.tsx",
  "@clerk/expo/native-components": "clerk.tsx",
  "@clerk/expo/token-cache": "clerk.tsx",
  "expo-observe": "observe.ts",
  "expo-updates": "updates.ts",
};
/** Inside a package that is used: the halves of expo-notifications that speak to Expo's own push service. */
const STAND_INS_INSIDE = {
  "/expo-notifications/build/": {
    "./DevicePushTokenAutoRegistration.fx": "expoPush.ts",
    "./getExpoPushTokenAsync": "expoPush.ts",
  },
};
function standInFor(file, name) {
  if (Object.hasOwn(STAND_INS, name)) return STAND_INS[name];
  for (const [folder, names] of Object.entries(STAND_INS_INSIDE))
    if (Object.hasOwn(names, name) && file.split(path.sep).join("/").includes(folder))
      return names[name];
  return undefined;
}

exports.STAND_INS = STAND_INS;
exports.standInFor = standInFor;
exports.withFork = function withFork(config) {
  const resolveRequest = config.resolver?.resolveRequest;
  return {
    ...config,
    transformer: {
      ...config.transformer,
      babelTransformerPath: path.join(__dirname, "transformer.cjs"),
    },
    resolver: {
      ...config.resolver,
      resolveRequest(context, name, platform) {
        const stand = standInFor(context.originModulePath, name);
        if (stand) return { type: "sourceFile", filePath: path.join(__dirname, "stubs", stand) };
        return (resolveRequest ?? context.resolveRequest)(context, name, platform);
      },
    },
  };
};
