const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

// Fork-only: T3CODE_PRISM_ANDROID_VERSION_CODE turns the build into the Prism Android app.
// app.config.ts applies this to the finished config, before Expo runs its plugin list.
const NETBIRD_DOMAIN_CONFIG = `
  <domain-config cleartextTrafficPermitted="false">
    <domain includeSubdomains="true">netbird.cloud</domain>
    <trust-anchors>
      <certificates src="system" />
      <certificates src="@raw/prism_netbird_ca" />
    </trust-anchors>
  </domain-config>`;

function withNetbirdCa(config) {
  // Registered before the plugin list, so this runs after withAndroidNetworkSecurityConfig writes the XML.
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const resDir = path.join(config.modRequest.platformProjectRoot, "app", "src", "main", "res");
      const xmlPath = path.join(resDir, "xml", "network_security_config.xml");
      const xml = fs.readFileSync(xmlPath, "utf8");
      if (!xml.includes("</base-config>")) {
        throw new Error(`${xmlPath} has no base-config to add the NetBird CA after.`);
      }
      fs.writeFileSync(
        xmlPath,
        xml.replace("</base-config>", `</base-config>${NETBIRD_DOMAIN_CONFIG}`),
      );
      fs.mkdirSync(path.join(resDir, "raw"), { recursive: true });
      fs.copyFileSync(
        path.join(__dirname, "prism-netbird-ca.crt"),
        path.join(resDir, "raw", "prism_netbird_ca.crt"),
      );
      return config;
    },
  ]);
}

module.exports = function withPrismAndroid(config) {
  const versionCode = Number(process.env.T3CODE_PRISM_ANDROID_VERSION_CODE ?? "0");
  if (!Number.isSafeInteger(versionCode) || versionCode < 0 || versionCode > 2_100_000_000) {
    throw new Error("T3CODE_PRISM_ANDROID_VERSION_CODE must be a valid Android version code.");
  }
  if (!versionCode) return config;
  return withNetbirdCa({
    ...config,
    name: "T3 Code (Prism)",
    scheme: "t3code-prism",
    updates: { ...config.updates, enabled: false },
    android: { ...config.android, package: "at.quickme.t3chat", versionCode },
  });
};
