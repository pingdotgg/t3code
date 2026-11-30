import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import { apiUrl, selectDownloads, macCopy, releasePageUrl } from "./releases.mjs";

const root = new URL("./", import.meta.url);
const output = new URL("./dist/", root);
let release = JSON.parse(await NodeFSP.readFile(new URL("release.json", root), "utf8"));
if (process.argv.includes("--refresh")) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(apiUrl, {
    signal: AbortSignal.timeout(30000),
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`Cannot refresh release: GitHub returned ${response.status}`);
  release = await response.json();
}
const downloads = selectDownloads(release);
const mac = macCopy(downloads);
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character],
  );
const href = (url) => (url ? `href="${escape(url)}"` : 'aria-disabled="true"');
const values = {
  version: escape(release.tag_name),
  releaseUrl: escape(releasePageUrl(release)),
  windowsHref: href(downloads.windows),
  windowsStatus: downloads.windows ? "PREVIEW AVAILABLE" : "NOT IN THIS RELEASE YET",
  macArmHref: href(downloads["mac-arm64"]),
  macIntelHref: href(downloads["mac-x64"]),
  macStatus: mac.status,
  macNote: escape(mac.note),
  macFaq: escape(mac.faq),
};
const template = await NodeFSP.readFile(new URL("index.html", root), "utf8");
const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
  if (!(key in values)) throw new Error(`Unknown template field: ${key}`);
  return values[key];
});
await NodeFSP.mkdir(new URL("assets/", output), { recursive: true });
await NodeFSP.writeFile(new URL("index.html", output), html);
await NodeFSP.writeFile(new URL(".nojekyll", output), "");
for (const name of ["styles.css", "app.mjs", "releases.mjs"]) {
  await NodeFSP.copyFile(new URL(name, root), new URL(name, output));
}
await NodeFSP.copyFile(
  new URL("../assets/brand/simplycode-logo.png", root),
  new URL("assets/simplycode-logo.png", output),
);
await NodeFSP.copyFile(
  new URL("assets/inter-latin.woff2", root),
  new URL("assets/inter-latin.woff2", output),
);
console.log(`Built ${NodeURL.fileURLToPath(output)} from ${release.tag_name}`);
for (const [platform, url] of Object.entries(downloads))
  console.log(`${platform}: ${url ?? "not published"}`);
