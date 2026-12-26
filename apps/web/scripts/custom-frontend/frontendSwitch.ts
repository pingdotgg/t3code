// oxlint-disable effecttsgo/node-builtin-import -- A plain Node CLI and service module for the user's machine, outside the Effect runtime.
/**
 * Swaps the folder the app loads, which reloads its window: ⇧⌘F switches between this fork and the
 * app's bundled client.
 * CLI: status | toggle | custom | standard | install-custom <dir> | refresh-standard
 * With downloaded builds also: update | auto-update on|off
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MODES = ["custom", "standard"] as const;
export type FrontendMode = (typeof MODES)[number];

const BADGES: Record<FrontendMode, string> = {
  custom: "Custom frontend",
  standard: "Standard frontend",
};

export const STATE_DIR =
  process.env.T3CODE_CUSTOM_FRONTEND_STATE ??
  NodePath.join(NodeOS.homedir(), "Library/Application Support/T3 Code Custom Frontend");
/** The folder the desktop app loads. */
export const FRONTEND_DIR = NodePath.join(STATE_DIR, "frontend");
const BUILDS_DIR = NodePath.join(STATE_DIR, "builds");
const MODE_FILE = NodePath.join(STATE_DIR, "mode");
/** Present while the standard frontend only stands in until the first custom build arrives. */
export const RESUME_FILE = NodePath.join(STATE_DIR, "resume-custom");
const STANDARD_VERSION_FILE = NodePath.join(STATE_DIR, "standard-version");
const DEFAULT_APP = "/Applications/T3 Code (Nightly).app";
const BUNDLED_CLIENT = "apps/server/dist/client";
/** Matches the port in apps/web/src/components/sidebar/SidebarGitHubActivity.tsx. */
export const SERVICE_PORT = Number(process.env.T3CODE_CUSTOM_FRONTEND_PORT ?? 5734);

const buildDir = (mode: FrontendMode) => NodePath.join(BUILDS_DIR, mode);

export function readConfig(key: string): string | undefined {
  try {
    const config = NodeFS.readFileSync(NodePath.join(STATE_DIR, "config"), "utf8");
    const line = new RegExp(`^${key}=(.*)$`, "m").exec(config)?.[1];
    // The installers write shell-quoted values (printf %q): undo backslash escapes.
    return line?.replace(/\\(.)/g, "$1") || undefined;
  } catch {
    return undefined;
  }
}

export const appPath = () => readConfig("APP") ?? DEFAULT_APP;

/** Installed by get.sh, which downloads finished builds instead of building a checkout. */
export const usesDownloads = () => readConfig("SOURCE") === "download";

export function readMode(): FrontendMode {
  try {
    const mode = NodeFS.readFileSync(MODE_FILE, "utf8").trim();
    return MODES.find((candidate) => candidate === mode) ?? "custom";
  } catch {
    return "custom";
  }
}

export function installedVersion(): string | null {
  const plist = NodeFS.readFileSync(NodePath.join(appPath(), "Contents/Info.plist"), "utf8");
  return (
    /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null
  );
}

export function status() {
  let standardVersion: string | null = null;
  try {
    standardVersion = NodeFS.readFileSync(STANDARD_VERSION_FILE, "utf8").trim();
  } catch {}
  const appVersion = installedVersion();
  return {
    mode: readMode(),
    frontendDir: FRONTEND_DIR,
    appVersion,
    standardVersion,
    standardCurrent: standardVersion === appVersion,
  };
}

/** Puts `next` in place of `target` with renames only, so the app never sees a half-written build. */
export function replaceDir(target: string, next: string) {
  const old = `${target}.old-${process.pid}`;
  if (NodeFS.existsSync(target)) NodeFS.renameSync(target, old);
  NodeFS.renameSync(next, target);
  NodeFS.rmSync(old, { recursive: true, force: true });
}

/** Where the build for `mode` lives right now: in the app's folder when active, else beside it. */
export const locationOf = (mode: FrontendMode) =>
  readMode() === mode ? FRONTEND_DIR : buildDir(mode);

/** Installs a freshly built folder, keeping the current mode. */
function installBuild(mode: FrontendMode, staged: string) {
  injectSwitcher(staged, mode);
  replaceDir(locationOf(mode), staged);
}

/** `move` renames `source` into place instead of copying it; it must be on the same volume. */
export function installCustom(source: string, move = false) {
  if (!NodeFS.existsSync(NodePath.join(source, "index.html"))) {
    throw new Error(`No index.html in ${source}`);
  }
  NodeFS.mkdirSync(BUILDS_DIR, { recursive: true });
  const staged = NodePath.join(BUILDS_DIR, `custom.next-${process.pid}`);
  NodeFS.rmSync(staged, { recursive: true, force: true });
  if (move) NodeFS.renameSync(source, staged);
  else NodeFS.cpSync(source, staged, { recursive: true });
  installBuild("custom", staged);
}

/** Extracts the installed app's bundled client, unless the copy already matches its version. */
export function refreshStandard(force = false): boolean {
  const version = installedVersion();
  if (!force && version !== null && status().standardVersion === version) {
    if (NodeFS.existsSync(NodePath.join(locationOf("standard"), "index.html"))) return false;
  }
  NodeFS.mkdirSync(BUILDS_DIR, { recursive: true });
  const staged = NodePath.join(BUILDS_DIR, `standard.next-${process.pid}`);
  NodeFS.rmSync(staged, { recursive: true, force: true });
  extractAsarDirectory(
    NodePath.join(appPath(), "Contents/Resources/app.asar"),
    BUNDLED_CLIENT,
    staged,
  );
  installBuild("standard", staged);
  NodeFS.writeFileSync(STANDARD_VERSION_FILE, `${version ?? "unknown"}\n`);
  return true;
}

export function use(mode: FrontendMode): FrontendMode {
  if (mode === "standard") refreshStandard();
  const current = readMode();
  if (current === mode) return mode;
  const next = buildDir(mode);
  if (!NodeFS.existsSync(NodePath.join(next, "index.html"))) {
    throw new Error(
      usesDownloads()
        ? "Better T3 for this version of T3 Code isn't ready yet. It installs by itself once it is."
        : `No ${mode} build yet. Run update.sh --force first.`,
    );
  }
  // Whoever switches has chosen, so nothing switches back later.
  NodeFS.rmSync(RESUME_FILE, { force: true });
  // Park the active build, then move the other one into the app's folder.
  NodeFS.rmSync(buildDir(current), { recursive: true, force: true });
  if (NodeFS.existsSync(FRONTEND_DIR)) NodeFS.renameSync(FRONTEND_DIR, buildDir(current));
  NodeFS.renameSync(next, FRONTEND_DIR);
  NodeFS.writeFileSync(MODE_FILE, `${mode}\n`);
  return mode;
}

export const toggle = () => use(readMode() === "custom" ? "standard" : "custom");

interface AsarEntry {
  readonly files?: Record<string, AsarEntry>;
  readonly size?: number;
  readonly offset?: string;
  readonly unpacked?: boolean;
  readonly link?: string;
}

/** Copies one directory out of an Electron asar archive (a JSON header, then file bytes). */
function extractAsarDirectory(archive: string, directory: string, destination: string) {
  const fd = NodeFS.openSync(archive, "r");
  try {
    const sizes = Buffer.alloc(16);
    NodeFS.readSync(fd, sizes, 0, 16, 0);
    const headerSize = sizes.readUInt32LE(4);
    const jsonSize = sizes.readUInt32LE(12);
    const json = Buffer.alloc(jsonSize);
    NodeFS.readSync(fd, json, 0, jsonSize, 16);
    const dataOffset = 8 + headerSize;
    let entry: AsarEntry = JSON.parse(json.toString("utf8")) as AsarEntry;
    for (const part of directory.split("/")) {
      const child = entry.files?.[part];
      if (!child) throw new Error(`${directory} is not in ${archive}`);
      entry = child;
    }
    const copy = (node: AsarEntry, relative: string) => {
      const target = NodePath.join(destination, relative);
      if (node.files) {
        NodeFS.mkdirSync(target, { recursive: true });
        for (const [name, child] of Object.entries(node.files)) {
          copy(child, NodePath.join(relative, name));
        }
      } else if (node.link === undefined) {
        if (node.unpacked) {
          NodeFS.copyFileSync(NodePath.join(`${archive}.unpacked`, directory, relative), target);
          return;
        }
        const bytes = Buffer.alloc(node.size ?? 0);
        NodeFS.readSync(fd, bytes, 0, bytes.length, dataOffset + Number(node.offset ?? 0));
        NodeFS.writeFileSync(target, bytes);
      }
    };
    copy(entry, "");
  } finally {
    NodeFS.closeSync(fd);
  }
}

const SWITCHER_MARK = "data-t3-frontend-switcher";

/**
 * A tiny inline script: no UI until you press a shortcut, then a short badge after the reload. It
 * listens on capture, so the app's own ⇧⌘F doesn't run. ⌃⌥⌘F still works.
 */
function switcherScript(mode: FrontendMode): string {
  const url = `http://127.0.0.1:${SERVICE_PORT}/frontend/toggle`;
  return `<script ${SWITCHER_MARK}>(()=>{const k="t3-frontend-switched";
let busy=false;
addEventListener("keydown",e=>{if(e.code!=="KeyF"||!e.metaKey||!(e.shiftKey?!e.ctrlKey&&!e.altKey:e.ctrlKey&&e.altKey))return;e.preventDefault();e.stopImmediatePropagation();
if(busy||e.repeat)return;busy=true;fetch(${JSON.stringify(url)},{method:"POST"}).then(async r=>{if(!r.ok)throw Error((await r.json().catch(()=>({}))).error);try{sessionStorage.setItem(k,"1")}catch{}}).catch(x=>alert("Couldn't switch frontends: "+(x instanceof TypeError||!x.message?"the T3 Code custom frontend service isn't running.":x.message))).finally(()=>{busy=false})},true);
let shown=false;try{shown=sessionStorage.getItem(k)==="1";sessionStorage.removeItem(k)}catch{}
if(!shown)return;const b=document.createElement("div");b.textContent=${JSON.stringify(BADGES[mode])};
b.style.cssText="position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:6px 12px;border-radius:999px;font:500 12px/1.4 system-ui,sans-serif;background:rgba(20,20,20,.9);color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:none;transition:opacity .3s";
const add=()=>{document.body.append(b);setTimeout(()=>{b.style.opacity="0";setTimeout(()=>b.remove(),300)},1600)};document.body?add():addEventListener("DOMContentLoaded",add)})()</script>`;
}

function injectSwitcher(directory: string, mode: FrontendMode) {
  const index = NodePath.join(directory, "index.html");
  const html = NodeFS.readFileSync(index, "utf8");
  if (html.includes(SWITCHER_MARK)) return;
  NodeFS.writeFileSync(
    index,
    html.replace("</head>", () => `${switcherScript(mode)}</head>`),
  );
}

// Not a top-level await: frontendDownload.ts imports this module, so each would wait for the other.
if (import.meta.main) void main();

async function main() {
  const [command = "status", argument] = process.argv.slice(2);
  try {
    switch (command) {
      case "status":
        console.log(JSON.stringify(status(), null, 2));
        break;
      case "toggle":
        console.log(`Switched to the ${toggle()} frontend.`);
        break;
      case "custom":
      case "standard":
        console.log(`Using the ${use(command)} frontend.`);
        break;
      case "install-custom":
        if (!argument) throw new Error("Usage: install-custom <build folder>");
        installCustom(NodePath.resolve(argument), process.argv.includes("--move"));
        console.log(`Installed the custom build from ${argument}.`);
        break;
      case "refresh-standard":
        console.log(refreshStandard(argument === "--force") ? "Refreshed." : "Already current.");
        break;
      case "update":
      case "auto-update": {
        if (!usesDownloads()) throw new Error("This setup builds from a checkout: use update.sh.");
        const downloads = await import("./frontendDownload.ts");
        if (command === "auto-update") {
          if (argument === "on" || argument === "off") downloads.setAutoUpdate(argument === "on");
          else if (argument) throw new Error("Usage: auto-update [on|off]");
          console.log(`Automatic updates are ${downloads.autoUpdate() ? "on" : "off"}.`);
        } else console.log(await downloads.update({ force: true }));
        break;
      }
      default:
        throw new Error(`Unknown command ${command}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
