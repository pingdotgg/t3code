import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const packageName = "com.gldroger.kin";

export function appLinks(env: {
  readonly KIN_APPLE_TEAM_ID?: string | undefined;
  readonly KIN_ANDROID_CERT_SHA256?: string | undefined;
}) {
  const teamId = env.KIN_APPLE_TEAM_ID;
  if (teamId && !/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new Error("KIN_APPLE_TEAM_ID must contain exactly 10 uppercase letters or digits.");
  }

  const fingerprints = env.KIN_ANDROID_CERT_SHA256
    ? env.KIN_ANDROID_CERT_SHA256.split(",").map((value) => value.trim())
    : [];
  if (fingerprints.some((value) => !/^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(value))) {
    throw new Error(
      "KIN_ANDROID_CERT_SHA256 must contain comma-separated SHA-256 fingerprints (32 colon-separated hex pairs each).",
    );
  }

  return {
    "apple-app-site-association.json": {
      applinks: {
        details: teamId
          ? [{ appIDs: [`${teamId}.${packageName}`], components: [{ "/": "/threads/*" }] }]
          : [],
      },
    },
    "assetlinks.json":
      fingerprints.length > 0
        ? [
            {
              relation: ["delegate_permission/common.handle_all_urls"],
              target: {
                namespace: "android_app",
                package_name: packageName,
                sha256_cert_fingerprints: [
                  ...new Set(fingerprints.map((value) => value.toUpperCase())),
                ],
              },
            },
          ]
        : [],
  };
}

if (import.meta.main) {
  const directory = process.argv[2];
  if (!directory) throw new Error("Usage: app-links.ts <output-directory>");
  const { KIN_APPLE_TEAM_ID, KIN_ANDROID_CERT_SHA256 } = process.env;
  const files = appLinks({ KIN_APPLE_TEAM_ID, KIN_ANDROID_CERT_SHA256 });

  if (!KIN_APPLE_TEAM_ID) {
    console.log("KIN_APPLE_TEAM_ID is unset: apple-app-site-association.json claims no app.");
  }
  if (!KIN_ANDROID_CERT_SHA256) {
    console.log("KIN_ANDROID_CERT_SHA256 is unset: assetlinks.json claims no app.");
  }
  for (const [name, body] of Object.entries(files)) {
    NodeFS.writeFileSync(NodePath.join(directory, name), `${JSON.stringify(body, null, 2)}\n`);
  }
}
