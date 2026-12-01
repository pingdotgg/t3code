// Creates a new Conn web panel from this starter:
//   bun apps/panels/starter/scripts/create.ts <folder> [--id my-panel] [--name "My Panel"]
// Copies the starter, its SDK (src/sdk) and lockfile into <folder>, renames it, and writes
// conn-panel.json. It needs no network; run `bun install --frozen-lockfile` in the new folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const STARTER_ID = "starter-panel";
const STARTER_NAME = "Starter Panel";
// The generator and its own test stay in the starter; generated panels do not need them.
const SKIPPED = new Set(["node_modules", "dist", "scripts/create.ts", "tests/unit/create.test.ts"]);

const { values, positionals } = NodeUtil.parseArgs({
  args: Bun.argv.slice(2),
  options: { id: { type: "string" }, name: { type: "string" } },
  allowPositionals: true,
});
const [folder] = positionals;
if (!folder) {
  console.error('Usage: bun create.ts <folder> [--id my-panel] [--name "My Panel"]');
  process.exit(1);
}

const target = NodePath.resolve(folder);
const id =
  values.id ??
  NodePath.basename(target)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
const name =
  values.name ?? id.replace(/-+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
  console.error(`"${id}" is not a valid panel id. Pass --id matching ^[a-z0-9][a-z0-9-]{0,47}$.`);
  process.exit(1);
}
if (NodeFS.existsSync(target) && NodeFS.readdirSync(target).length > 0) {
  console.error(`${target} already exists and is not empty.`);
  process.exit(1);
}

const starter = NodePath.resolve(import.meta.dir, "..");
NodeFS.cpSync(starter, target, {
  recursive: true,
  filter: (source) => !SKIPPED.has(NodePath.relative(starter, source)),
});

const envVar = `CONN_WEB_PANEL_${id.toUpperCase().replaceAll("-", "_")}_URL`;
const htmlEscape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// Each anchor is replaced with the name escaped for its own file format, so any display name
// (quotes, `$`, `<`, backslashes, emoji) produces valid JSON, TypeScript and HTML.
const edits: Record<string, [anchor: string, replacement: string][]> = {
  "package.json": [[`"name": "${STARTER_ID}"`, `"name": "${id}"`]],
  "bun.lock": [[`"name": "${STARTER_ID}"`, `"name": "${id}"`]],
  "conn-panel.json": [
    [`"id": "${STARTER_ID}"`, `"id": "${id}"`],
    [`"name": "${STARTER_NAME}"`, `"name": ${JSON.stringify(name)}`],
  ],
  "src/panel.ts": [
    [`id: "${STARTER_ID}"`, `id: "${id}"`],
    [`name: "${STARTER_NAME}"`, `name: ${JSON.stringify(name)}`],
  ],
  "index.html": [[`<title>${STARTER_NAME}</title>`, `<title>${htmlEscape(name)}</title>`]],
  "README.md": [
    [`# ${STARTER_NAME}\n`, `# ${name.replace(/\s+/g, " ")}\n`],
    ["CONN_WEB_PANEL_STARTER_PANEL_URL", envVar],
    ["~/.conn/panels/<id>", `~/.conn/panels/${id}`],
  ],
};
for (const [file, replacements] of Object.entries(edits)) {
  const path = NodePath.join(target, file);
  let text = NodeFS.readFileSync(path, "utf8");
  for (const [anchor, replacement] of replacements) {
    if (!text.includes(anchor)) throw new Error(`${file} no longer contains ${anchor}`);
    text = text.replaceAll(anchor, () => replacement);
  }
  NodeFS.writeFileSync(path, text);
}

const manifest = Bun.spawnSync(["bun", "scripts/manifest.ts", "--check"], {
  cwd: target,
  stdio: ["ignore", "inherit", "inherit"],
});
if (manifest.exitCode !== 0) process.exit(manifest.exitCode ?? 1);

const shellQuote = (text: string) =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

console.log(`
Created ${name} (${id}) in ${target}

  cd ${shellQuote(NodePath.relative(process.cwd(), target) || ".")}
  bun install --frozen-lockfile
  bun run dev        # standalone at http://127.0.0.1:5190
  bun run verify     # typecheck, tests, build, browser test

Embedded with hot reload: keep bun run dev running and start Conn with
  ${envVar}=http://127.0.0.1:5190

Install it in Conn by placing or linking the folder at ~/.conn/panels/${id} and running bun run build.
`);
