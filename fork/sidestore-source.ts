// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Release script run by plain Node in CI, with no Effect runtime.
// Writes the SideStore (AltStore format) source for a release's .ipa. Users add
//   https://github.com/<repo>/releases/latest/download/sidestore-source.json
// once; SideStore then installs and updates J4 Code from each release.
//
// Usage: node fork/sidestore-source.ts <ios-info.json> <ipa> <repo> <tag> <out.json>

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [infoPath, ipaPath, repo, tag, outPath] = process.argv.slice(2);
if (!infoPath || !ipaPath || !repo || !tag || !outPath) {
  throw new Error("usage: node fork/sidestore-source.ts <ios-info.json> <ipa> <repo> <tag> <out>");
}

const info = JSON.parse(NodeFS.readFileSync(infoPath, "utf8")) as Record<string, unknown>;
const ipa = NodeFS.readFileSync(ipaPath);
const releaseUrl = `https://github.com/${repo}/releases/download/${tag}`;
const iconUrl = `https://raw.githubusercontent.com/${repo}/${tag}/fork/branding/ios-1024.png`;
// SideStore refuses an app whose privacy permissions the source does not declare.
const privacy = Object.fromEntries(
  Object.entries(info).filter(([key]) => /^NS\w*UsageDescription$/.test(key)),
);

const source = {
  name: "J4 Code",
  identifier: `${String(info.CFBundleIdentifier)}.source`,
  subtitle: "Unofficial builds of the T3 Code fork",
  sourceURL: `https://github.com/${repo}/releases/latest/download/sidestore-source.json`,
  iconURL: iconUrl,
  apps: [
    {
      name: info.CFBundleDisplayName ?? info.CFBundleName,
      bundleIdentifier: info.CFBundleIdentifier,
      developerName: "J4 Code (unofficial T3 Code fork)",
      subtitle: "Coding agents on your own machines",
      localizedDescription: `Built from github.com/${repo}. J4 Code is an unofficial fork of T3 Code and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.`,
      iconURL: iconUrl,
      versions: [
        {
          version: info.CFBundleShortVersionString,
          buildVersion: info.CFBundleVersion,
          date: new Date().toISOString(),
          localizedDescription: `J4 Code ${tag.replace(/^v/, "")}`,
          downloadURL: `${releaseUrl}/${NodePath.basename(ipaPath)}`,
          size: ipa.length,
          sha256: NodeCrypto.createHash("sha256").update(ipa).digest("hex"),
          minOSVersion: info.MinimumOSVersion,
        },
      ],
      appPermissions: { entitlements: [], privacy },
    },
  ],
  news: [],
};
NodeFS.writeFileSync(outPath, `${JSON.stringify(source, null, 2)}\n`);
console.log(
  `SideStore source for ${String(source.apps[0]!.versions[0]!.version)} written to ${outPath}`,
);
