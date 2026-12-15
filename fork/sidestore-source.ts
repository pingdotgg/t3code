// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Release script run by plain Node in CI, with no Effect runtime.
// Writes the SideStore (AltStore format) source for a release's .ipa files. Users add
//   https://github.com/<repo>/releases/latest/download/sidestore-source.json
// once; SideStore then installs and updates J4 Code and J4 Code Nitro from each release.
//
// Usage: node fork/sidestore-source.ts <repo> <tag> <out.json> [--previous <source.json>]
//          [<ios-info.json> <ipa>]...
// An app this release did not build keeps its entry from --previous, which still points at the
// ipa of the release that built it. An app that never had an ipa is not listed.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const USAGE =
  "usage: node fork/sidestore-source.ts <repo> <tag> <out> [--previous <source.json>] [<ios-info.json> <ipa>]...";
const [repo, tag, outPath, ...rest] = process.argv.slice(2);
if (!repo || !tag || !outPath) throw new Error(USAGE);
let previousPath: string | undefined;
const builds: Array<{ readonly infoPath: string; readonly ipaPath: string }> = [];
for (let index = 0; index < rest.length; index += 2) {
  const [first, second] = [rest[index], rest[index + 1]];
  if (!first || !second) throw new Error(USAGE);
  if (first === "--previous") previousPath = second;
  else builds.push({ infoPath: first, ipaPath: second });
}

const iconUrl = (file: string) =>
  `https://raw.githubusercontent.com/${repo}/${tag}/fork/branding/${file}`;
const DISCLAIMER = `Built from github.com/${repo}. J4 Code is an unofficial fork of T3 Code and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.`;
// Keyed by bundle id; the rest of each entry comes from the build.
const APPS: Record<
  string,
  { readonly subtitle: string; readonly about: string; readonly icon: string }
> = {
  "de.digimondo.j4code": {
    subtitle: "Coding agents on your own machines",
    about: DISCLAIMER,
    icon: "ios-1024.png",
  },
  "de.digimondo.j4code.nitro": {
    subtitle: "J4 Code on Nitro UI, a native renderer",
    about: `The Nitro UI client of J4 Code. It pairs with your computers by link over your network or Tailscale; it has no T3 Connect. ${DISCLAIMER}`,
    icon: "nitro-ios-1024.png",
  },
};

function appEntry({ infoPath, ipaPath }: (typeof builds)[number]) {
  const info = JSON.parse(NodeFS.readFileSync(infoPath, "utf8")) as Record<string, unknown>;
  const bundleId = String(info.CFBundleIdentifier);
  const app = APPS[bundleId];
  if (app === undefined) throw new Error(`sidestore-source: no listing for ${bundleId}`);
  const ipa = NodeFS.readFileSync(ipaPath);
  const name = String(info.CFBundleDisplayName ?? info.CFBundleName);
  // SideStore refuses an app whose privacy permissions the source does not declare.
  const privacy = Object.fromEntries(
    Object.entries(info).filter(([key]) => /^NS\w*UsageDescription$/.test(key)),
  );
  return {
    name,
    bundleIdentifier: bundleId,
    developerName: "J4 Code (unofficial T3 Code fork)",
    subtitle: app.subtitle,
    localizedDescription: app.about,
    iconURL: iconUrl(app.icon),
    versions: [
      {
        version: info.CFBundleShortVersionString,
        buildVersion: info.CFBundleVersion,
        date: new Date().toISOString(),
        localizedDescription: `${name} ${tag.replace(/^v/, "")}`,
        downloadURL: `https://github.com/${repo}/releases/download/${tag}/${NodePath.basename(ipaPath)}`,
        size: ipa.length,
        sha256: NodeCrypto.createHash("sha256").update(ipa).digest("hex"),
        minOSVersion: info.MinimumOSVersion,
      },
    ],
    appPermissions: { entitlements: [], privacy },
  };
}

const apps: Array<{ readonly bundleIdentifier: unknown }> = builds.map(appEntry);
if (previousPath !== undefined && NodeFS.existsSync(previousPath)) {
  const previous = JSON.parse(NodeFS.readFileSync(previousPath, "utf8")) as {
    readonly apps?: ReadonlyArray<{ readonly bundleIdentifier: unknown }>;
  };
  for (const app of previous.apps ?? []) {
    if (!apps.some((built) => built.bundleIdentifier === app.bundleIdentifier)) apps.push(app);
  }
}
if (apps.length === 0)
  throw new Error("sidestore-source: no app was built and no source came before");
// Ordered like APPS, so J4 Code stays first.
const order = Object.keys(APPS);
apps.sort(
  (a, b) => order.indexOf(String(a.bundleIdentifier)) - order.indexOf(String(b.bundleIdentifier)),
);

const source = {
  name: "J4 Code",
  // Fixed: SideStore treats a source with another identifier as a different source.
  identifier: "de.digimondo.j4code.source",
  subtitle: "Unofficial builds of the T3 Code fork",
  sourceURL: `https://github.com/${repo}/releases/latest/download/sidestore-source.json`,
  iconURL: iconUrl("ios-1024.png"),
  apps,
  news: [],
};
NodeFS.writeFileSync(outPath, `${JSON.stringify(source, null, 2)}\n`);
console.log(
  `SideStore source with ${apps.map((app) => String(app.bundleIdentifier)).join(", ")} written to ${outPath}`,
);
