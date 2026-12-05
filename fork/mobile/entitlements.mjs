// An iPhone app signed for the App Store must keep every entitlement its archive was signed with, with production push and
// no debugger: an archive built unsigned loses them in the export and still uploads. Problems name entitlements, never their
// values (those hold the team). usage: node fork/mobile/entitlements.mjs <archive's Invincible.app> <exported Invincible.app>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

/** The problems with `exported` (an app or extension signed for distribution) given `archived` (the same, as archived). */
export function compare(archived, exported) {
  const problems = [];
  for (const [key, value] of Object.entries(archived)) {
    if (key === "get-task-allow" || key === "aps-environment") continue;
    if (!(key in exported)) problems.push(`${key} is missing`);
    else if (!NodeUtil.isDeepStrictEqual(value, exported[key]))
      problems.push(`${key} differs from the archive's`);
  }
  if (exported["get-task-allow"] !== false)
    problems.push("get-task-allow isn't false: a debugger could attach");
  if ("aps-environment" in archived && exported["aps-environment"] !== "production")
    problems.push("aps-environment isn't production");
  for (const key of Object.keys(exported))
    if (!(key in archived) && key !== "beta-reports-active" && key !== "get-task-allow")
      problems.push(`${key} is new`);
  return problems;
}

/** What the production app and its extensions must carry, whatever the archive has: its group, keychain and push. */
export function required(entitlements, { app }) {
  const problems = [];
  const groups = entitlements["com.apple.security.application-groups"];
  if (!Array.isArray(groups) || !groups.includes("group.sh.invincible.bot"))
    problems.push("the app group is missing");
  if (app) {
    const keychain = entitlements["keychain-access-groups"];
    if (
      !Array.isArray(keychain) ||
      !keychain.some((group) => String(group).endsWith(".sh.invincible.bot"))
    )
      problems.push("the keychain group is missing");
    if (entitlements["aps-environment"] !== "production") problems.push("push isn't production");
  }
  return problems;
}

/** The extensions the production app ships with, by bundle id: one missing from both archive and export is still missing. */
export const EXTENSIONS = ["sh.invincible.bot.sharing", "sh.invincible.bot.widgets"];

export function missingExtensions(ids) {
  return EXTENSIONS.filter((id) => !ids.includes(id)).map((id) => `the extension ${id} is missing`);
}

/** The app and its extensions, by their path inside the app. */
function bundles(app) {
  const plugins = NodePath.join(app, "PlugIns");
  const extensions = NodeFS.existsSync(plugins)
    ? NodeFS.readdirSync(plugins)
        .filter((name) => name.endsWith(".appex"))
        .sort()
    : [];
  return [".", ...extensions.map((name) => NodePath.join("PlugIns", name))];
}

function entitlements(bundle) {
  const xml = NodeChildProcess.execFileSync(
    "codesign",
    ["-d", "--entitlements", "-", "--xml", bundle],
    {
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const json = NodeChildProcess.execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
    input: xml,
  });
  return JSON.parse(json.toString());
}

if (
  process.argv[1] !== undefined &&
  import.meta.filename === NodeFS.realpathSync(process.argv[1])
) {
  const [archivedApp, exportedApp] = process.argv.slice(2);
  if (!archivedApp || !exportedApp) {
    console.error("usage: entitlements.mjs <archive's app> <exported app>");
    process.exit(2);
  }
  const archived = bundles(archivedApp);
  const exported = bundles(exportedApp);
  let failed = NodeUtil.isDeepStrictEqual(archived, exported) ? 0 : 1;
  const ids = exported
    .filter((bundle) => bundle !== ".")
    .map((bundle) =>
      NodeChildProcess.execFileSync(
        "plutil",
        ["-extract", "CFBundleIdentifier", "raw", NodePath.join(exportedApp, bundle, "Info.plist")],
        { encoding: "utf8" },
      ).trim(),
    );
  for (const problem of missingExtensions(ids)) {
    console.log(problem);
    failed = 1;
  }
  if (failed)
    console.log(`the extensions differ: ${archived.join(", ")} against ${exported.join(", ")}`);
  for (const bundle of archived) {
    const exportedEntitlements = entitlements(NodePath.join(exportedApp, bundle));
    const problems = [
      ...compare(entitlements(NodePath.join(archivedApp, bundle)), exportedEntitlements),
      ...required(exportedEntitlements, { app: bundle === "." }),
    ];
    const name = bundle === "." ? NodePath.basename(archivedApp) : NodePath.basename(bundle);
    if (problems.length === 0) console.log(`${name}: as archived, for the App Store`);
    else {
      for (const problem of problems) console.log(`${name}: ${problem}`);
      failed = 1;
    }
  }
  process.exit(failed);
}
