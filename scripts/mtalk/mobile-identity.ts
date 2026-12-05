/**
 * The one place the mobile app's name, URL scheme and bundle id are spelled. `apps/mobile/app.config.ts`
 * builds from it, and every script that builds, installs, opens or deep-links the app reads it, so an
 * upstream merge cannot leave tooling pointed at upstream's app.
 */
function identity(appName: string, scheme: string, bundleId: string) {
  // Expo names the Xcode workspace, scheme and .app after the app name with punctuation removed.
  return { appName, scheme, bundleId, xcodeName: appName.replace(/[^A-Za-z0-9]/g, "") };
}

export const MOBILE_IDENTITY = {
  development: identity("mTalk Dev", "mtalk-dev", "com.markwai.mtalk.dev"),
  preview: identity("mTalk Preview", "mtalk-preview", "com.markwai.mtalk.preview"),
  production: identity("mTalk", "mtalk", "com.markwai.mtalk"),
};

export const DEV_CLIENT = MOBILE_IDENTITY.development;
