#!/usr/bin/env node
// Prints the report of what moved upstream since the Conn Server last followed it: the contract,
// /mcp, keybindings, scopes, engine commands, HTTP routes and the upstream files each part
// follows, and what the Conn Server does not serve. tools/audit.sh calls it (--from, --to).
//
//   node tools/bump-report.mjs --before <snapshot dir> --from <old sha> --to <new sha>
//        [--checks <file>] [--binary <conn-server>] [--reference-events <file>]
//   node tools/bump-report.mjs --tool-digests <gen-tools --all output> <out>
//
// --before holds the generated files as they were before regeneration, at their repository paths.
// The files of this repository are the state after the bump. `--checks` has one line per check:
// `ok <name>`, `FAIL <name>` or `skip <name>`. `--binary` is started once with a temp state
// folder to read its method coverage line, then stopped. `--reference-events` is the output of
// tools/reference-events.mjs after --capture. Reads the upstream checkout's Git history only.
//
// The report starts with "What to do": the red checks, the served methods and /mcp tools whose
// shape changed, the provider files that moved with the result of their conformance checks,
// and pins that differ. The long lists follow.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { t3Root, repoRoot } from "./t3.mjs";
import { binaryCoverage, handlerArms, registeredTags, servedCount as countOf } from "./served.mjs";
import { gitEnv } from "./sealed-env.mjs";

const args = process.argv.slice(2);

// `--tool-digests`: keeps one digest per tool field, so tools/upkeep/mcp-tools.json stays small
// and the next bump can say which field of which tool changed.
if (args[0] === "--tool-digests") {
  const { tools } = JSON.parse(NodeFS.readFileSync(args[1], "utf8"));
  const digest = (value) =>
    NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
  const rows = tools
    .map((tool) => ({
      name: tool.name,
      fields: Object.fromEntries(
        Object.keys(tool)
          .filter((k) => k !== "name")
          .sort()
          .map((k) => [k, digest(tool[k])]),
      ),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const text = `{"tools": [\n${rows.map((r) => `  ${JSON.stringify(r)}`).join(",\n")}\n]}\n`;
  NodeFS.writeFileSync(args[2], text);
  console.log(`wrote digests of ${rows.length} tools to ${args[2]}`);
  process.exit(0);
}
const option = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const before = option("--before");
const from = option("--from");
const to = option("--to");
if (!before || !from || !to) {
  console.error("usage: bump-report.mjs --before <dir> --from <sha> --to <sha> [--checks <file>] [--binary <path>]");
  process.exit(2);
}
const upstream = t3Root();

const readText = (root, rel) => {
  const file = NodePath.join(root, rel);
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
};
const readJson = (root, rel) => {
  const text = readText(root, rel);
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
};
const git = (...gitArgs) => {
  try {
    return NodeChildProcess.execFileSync("git", ["-C", upstream, ...gitArgs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(),
    });
  } catch {
    return undefined;
  }
};
const short = (sha) => sha.slice(0, 10);
const out = [];
const line = (text = "") => out.push(text);
const list = (label, names, max = 40) => {
  if (names.length === 0) return;
  const shown = names.slice(0, max).join(", ");
  line(`  ${label} (${names.length}): ${shown}${names.length > max ? ", …" : ""}`);
};

// ---- Header and checks -------------------------------------------------------------------

const commits = git("rev-list", "--count", `${from}..${to}`)?.trim();
const back = git("rev-list", "--count", `${to}..${from}`)?.trim();
const direction =
  commits !== undefined && back !== undefined
    ? Number(back) === 0
      ? `${commits} commits forward`
      : Number(commits) === 0
        ? `${back} commits back`
        : `${commits} commits forward, ${back} back`
    : "commit distance unknown";
line(`# Upstream T3 changes ${short(from)} → ${short(to)} (${direction})`);

const oldMethods = readJson(before, "crates/conn-contract/methods.json");
const newMethods = readJson(repoRoot, "crates/conn-contract/methods.json");
// Files from before 2026-11-15 hold `commit`; later ones the inputs' `contractDigest`.
const contractId = (file) => file?.contractDigest ?? file?.commit;
if (oldMethods && newMethods && contractId(oldMethods) !== contractId(newMethods)) {
  line(`Contract: ${short(contractId(oldMethods))} → ${short(contractId(newMethods))}`);
} else if (newMethods) {
  line(`Contract: ${short(contractId(newMethods))} (unchanged)`);
}

const serverVersion = (root) =>
  /T3_SERVER_VERSION: &str = "([^"]+)"/.exec(readText(root, "crates/conn-contract/src/upstream.rs") ?? "")?.[1];
const oldVersion = serverVersion(before);
const newVersion = serverVersion(repoRoot);
line(
  oldVersion !== newVersion
    ? `T3 server version: ${oldVersion ?? "?"} → ${newVersion ?? "?"} (conn_contract::T3_SERVER_VERSION; clients and the Codex provider see it)`
    : `T3 server version: ${newVersion ?? "?"} (unchanged)`,
);

// Everything a person must act on, printed at the top under "What to do".
const headerEnd = out.length;
const todo = [];
const act = (text) => todo.push(text);
const CHECK_HINTS = {
  "cargo clippy": "a changed contract type; follow the served methods below in crates/conn-server/src/methods",
  "cargo test": "a changed contract type or a hand-kept table; read the failing test",
  "release build": "a changed contract type",
  "codex conformance": "what the server sends to codex differs from the T3 server; follow CodexAdapterV2",
  "claude conformance": "what the claude CLI gets differs from the T3 server; follow ClaudeAdapterV2",
  "claude t3-replay": "a T3 Claude transcript changed its result; see tools/t3-replay/expected-failures.txt",
  "check-copies": "a hand-kept table differs from upstream; the check prints the value",
  "decode coverage": "a newly served method has no decoding run; add a call to effect-client.mjs",
  parity: "an /mcp answer differs from the T3 server",
  "settings-diff": "the T3 server's settings rules moved; follow the printed path in settings.rs",
};
const checkRows = [];
const checkState = (name) => {
  const row = checkRows.find((r) => r.slice(r.indexOf(" ") + 1) === name);
  return row === undefined ? "not run" : row.slice(0, row.indexOf(" ")).replace("FAIL", "FAILED").replace("ok", "passed").replace("skip", "skipped");
};

const checksFile = option("--checks");
let failedChecks = [];
if (checksFile && NodeFS.existsSync(checksFile)) {
  const rows = NodeFS.readFileSync(checksFile, "utf8").split("\n").filter(Boolean);
  checkRows.push(...rows);
  const by = (kind) => rows.filter((r) => r.startsWith(`${kind} `)).map((r) => r.slice(kind.length + 1));
  failedChecks = by("FAIL");
  line();
  const notRun = by("skip").some((name) => name.startsWith("tools/check.sh"));
  line(
    failedChecks.length > 0
      ? `## Checks: RED (${failedChecks.length} failed)`
      : notRun
        ? "## Checks: generators ok; tools/check.sh NOT RUN"
        : "## Checks: green",
  );
  list("failed", failedChecks);
  for (const name of failedChecks) {
    act(`Red check: ${name}${CHECK_HINTS[name] ? ` (${CHECK_HINTS[name]})` : ""}. Read the log, then docs/upkeep.md "Fix a red bump".`);
  }
  line(`  passed ${by("ok").length}${by("skip").length ? `, skipped: ${by("skip").join(", ")}` : ""}`);
}

// ---- Contract ----------------------------------------------------------------------------

/** Top-level items of generated.rs: name -> text. `lit::X` for the literal types. */
function parseItems(text) {
  const items = new Map();
  if (text === undefined) return items;
  const lines = text.split("\n");
  let pending = [];
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (row.startsWith("pub mod lit {")) {
      for (i++; i < lines.length && lines[i] !== "}"; i++) {
        const m = /^\s+literal!\((\w+)\s*=/.exec(lines[i]);
        if (m) items.set(`lit::${m[1]}`, lines[i].trim());
      }
      pending = [];
      continue;
    }
    if (row.startsWith("#[") || row.startsWith("///")) {
      pending.push(row);
      continue;
    }
    let name;
    const decl = /^pub (?:struct|enum|type) (\w+)/.exec(row);
    const macro = /^(\w+)! \{/.exec(row);
    if (decl) name = decl[1];
    else if (macro) name = /^\s+(\w+)/.exec(lines[i + 1] ?? "")?.[1];
    if (name === undefined) {
      pending = [];
      continue;
    }
    const body = [...pending, row];
    const single = row.endsWith(";") || (decl && !row.endsWith("{"));
    if (!single) {
      for (i++; i < lines.length; i++) {
        body.push(lines[i]);
        if (lines[i] === "}") break;
      }
    }
    items.set(name, body.join("\n"));
    pending = [];
  }
  return items;
}

const identifiers = (text) => {
  const found = new Set();
  for (const m of text.matchAll(/\blit::(\w+)/g)) found.add(`lit::${m[1]}`);
  for (const m of text.replace(/"(?:[^"\\]|\\.)*"/g, '""').matchAll(/\b[A-Z]\w*/g)) found.add(m[0]);
  return found;
};

function closure(items, roots) {
  const seen = new Set();
  const stack = [...roots].filter((r) => items.has(r));
  while (stack.length) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const ref of identifiers(items.get(name))) if (items.has(ref) && !seen.has(ref)) stack.push(ref);
  }
  return seen;
}

// The methods this server registers, read from its sources.
const allMethods = newMethods?.methods ?? [];
const registered = registeredTags(new Set(allMethods.map((m) => m.tag)));
const servedMark = (tag) => (registered.has(tag) ? `${tag}*` : tag);

const oldItems = parseItems(readText(before, "crates/conn-contract/src/generated.rs"));
const newItems = parseItems(readText(repoRoot, "crates/conn-contract/src/generated.rs"));
const oldReport = readJson(before, "crates/conn-contract/generated/report.json");
const newReport = readJson(repoRoot, "crates/conn-contract/generated/report.json");
const oldRows = new Map((oldReport?.methodTypes ?? []).map((m) => [m.tag, m]));
const newRows = new Map((newReport?.methodTypes ?? []).map((m) => [m.tag, m]));
const changedItems = new Set();
for (const [name, text] of newItems) if (oldItems.has(name) && oldItems.get(name) !== text) changedItems.add(name);
const addedItems = [...newItems.keys()].filter((n) => !oldItems.has(n));
const removedItems = [...oldItems.keys()].filter((n) => !newItems.has(n));

const PARTS = [
  ["payload", "payload"],
  ["success", "result"],
  ["error", "error"],
  ["item", "item"],
];
const tagged = (tag, row) => `${servedMark(tag)}${row?.stream ? " [stream]" : ""}`;
const addedMethods = [...newRows.keys()].filter((t) => !oldRows.has(t)).sort();
const removedMethods = [...oldRows.keys()].filter((t) => !newRows.has(t)).sort();
const changedMethods = [];
/** Served methods whose shape changed, grouped by the types that moved. */
const servedChanged = new Map();
for (const [tag, row] of [...newRows].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const old = oldRows.get(tag);
  if (old === undefined) continue;
  const parts = [];
  // What moved, without the part labels: the key that groups served methods with one cause.
  const touched = [];
  if (old.stream !== row.stream) {
    parts.push(row.stream ? "now a stream" : "no longer a stream");
    touched.push("stream");
  }
  for (const [key, label] of PARTS) {
    if ((old[key] ?? "") !== (row[key] ?? "")) {
      parts.push(`${label} ${old[key] ?? "none"} → ${row[key] ?? "none"}`);
      touched.push(`${old[key] ?? "none"} → ${row[key] ?? "none"}`);
      continue;
    }
    if (row[key] === undefined) continue;
    const roots = identifiers(row[key]);
    const oldSet = closure(oldItems, roots);
    const newSet = closure(newItems, roots);
    const moved = [...newSet].filter((n) => !oldSet.has(n) || changedItems.has(n));
    const gone = [...oldSet].filter((n) => !newSet.has(n));
    if (moved.length + gone.length > 0) {
      const names = [...moved, ...gone].sort();
      touched.push(...names);
      parts.push(`${label} (${names.slice(0, 4).join(", ")}${names.length > 4 ? `, +${names.length - 4}` : ""})`);
    }
  }
  if (parts.length) {
    changedMethods.push(`${tagged(tag, row)}: ${parts.join("; ")}`);
    if (registered.has(tag)) {
      const cause = [...new Set(touched)].sort().join(", ");
      servedChanged.set(cause, [...(servedChanged.get(cause) ?? []), tag]);
    }
  }
}

line();
line(`## Contract: ${oldRows.size} → ${newRows.size} methods (* = served)`);
if (newItems.size === 0) line("  generated.rs is missing or empty: gen-contract failed, so no method diff.");
list("added", addedMethods.map((t) => tagged(t, newRows.get(t))));
list("removed", removedMethods.map((t) => tagged(t, oldRows.get(t))));
if (changedMethods.length) {
  line(`  changed (${changedMethods.length}):`);
  for (const row of changedMethods.slice(0, 40)) line(`    ${row}`);
  if (changedMethods.length > 40) line(`    … ${changedMethods.length - 40} more`);
}
for (const [cause, tags] of servedChanged) {
  const shown = cause.length > 160 ? `${cause.slice(0, 160)}…` : cause;
  act(
    `Served method${tags.length > 1 ? "s" : ""} changed shape through ${shown}: ${tags.join(", ")}. ` +
      "Read what the T3 server sends now; the decode coverage and effect-client checks prove the client still decodes it.",
  );
}
if (addedMethods.length + removedMethods.length + changedMethods.length === 0 && newItems.size) {
  line("  no method changed shape");
}
line(
  `  Rust items: ${addedItems.length} added, ${removedItems.length} removed, ${changedItems.size} changed` +
    (newReport ? `; opaque fallbacks ${oldReport?.opaqueFallbacks ?? "?"} → ${newReport.opaqueFallbacks}` : ""),
);
if (newReport && oldReport && newReport.opaqueFallbacks > oldReport.opaqueFallbacks) {
  line("  RED: more Opaque fallbacks: the generator met a shape it cannot map (generated/report.json); follow-conn.sh fails the `opaque fallbacks` step.");
}

// ---- /mcp --------------------------------------------------------------------------------

const toolsOf = (root) => {
  const json = readJson(root, "tools/upkeep/mcp-tools.json");
  return json === undefined ? undefined : new Map(json.tools.map((t) => [t.name, t.fields]));
};
const oldTools = toolsOf(before);
const newTools = toolsOf(repoRoot);
const served = new Set(
  (readText(repoRoot, "crates/conn-mcp/tools.implemented") ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#")),
);
const mark = (name) => (served.has(name) ? `${name}*` : name);
line();
if (oldTools === undefined || newTools === undefined) {
  line("## /mcp tools: no tool list to compare (tools/upkeep/mcp-tools.json missing).");
} else {
  line(`## /mcp tools: ${oldTools.size} → ${newTools.size} in the T3 server, ${served.size} served (* = served)`);
  list("added", [...newTools.keys()].filter((n) => !oldTools.has(n)).sort().map(mark));
  const removedTools = [...oldTools.keys()].filter((n) => !newTools.has(n)).sort();
  list("removed", removedTools.map(mark));
  for (const name of removedTools.filter((n) => served.has(n))) {
    act(`Served /mcp tool removed upstream: ${name}. Remove it from tools.implemented and conn-mcp.`);
  }
  const changed = [];
  for (const [name, tool] of [...newTools].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const old = oldTools.get(name);
    if (old === undefined) continue;
    const keys = [...new Set([...Object.keys(old), ...Object.keys(tool)])].filter(
      (k) => JSON.stringify(old[k]) !== JSON.stringify(tool[k]),
    );
    if (keys.length) changed.push(`${mark(name)} (${keys.join(", ")})`);
    if (keys.length && served.has(name)) {
      act(`Served /mcp tool changed: ${name} (${keys.join(", ")}). Follow OrchestratorMcpService.ts; prove it with parity.mjs and conn-mcp tests.`);
    }
  }
  list("changed", changed);
  if (changed.length === 0 && oldTools.size === newTools.size) line("  no tool changed");
}
for (const [rel, what] of [
  ["crates/conn-mcp/src/instructions.txt", "agent instructions text"],
  ["crates/conn-mcp/src/claude-instructions.txt", "Claude system prompt texts (the Claude conformance check must still show no differences)"],
]) {
  const a = readText(before, rel);
  const b = readText(repoRoot, rel);
  if (a !== b) line(`  ${what} changed (${rel})`);
}

// ---- Keybindings -------------------------------------------------------------------------

const keys = (root) => readJson(root, "crates/conn-server/keybindings.defaults.json");
const oldKeys = keys(before);
const newKeys = keys(repoRoot);
line();
if (!oldKeys || !newKeys) {
  line("## Keybindings: no defaults file to compare");
} else {
  const rows = (k) =>
    new Set([...k.defaults, ...k.late].map((b) => `${b.key} → ${b.command}${b.when ? ` (when ${b.when})` : ""}`));
  const a = rows(oldKeys);
  const b = rows(newKeys);
  const added = [...b].filter((r) => !a.has(r));
  const removed = [...a].filter((r) => !b.has(r));
  const limits =
    oldKeys.maxCount !== newKeys.maxCount || oldKeys.maxWhenDepth !== newKeys.maxWhenDepth
      ? `; limits ${oldKeys.maxCount}/${oldKeys.maxWhenDepth} → ${newKeys.maxCount}/${newKeys.maxWhenDepth}`
      : "";
  line(`## Keybindings: ${added.length} added, ${removed.length} removed${limits}`);
  list("added", added, 12);
  list("removed", removed, 12);
}

// ---- Scopes ------------------------------------------------------------------------------

const SCOPES_RS = "crates/conn-server/src/scopes/generated.rs";
/** The generated scope file: the table and each list, or undefined when missing. */
function scopeTables(root) {
  const text = readText(root, SCOPES_RS);
  if (text === undefined) return undefined;
  const block = (name) => {
    const m = new RegExp(`const ${name}: &\\[[^\\]]*\\] = &\\[([\\s\\S]*?)\\];`).exec(text);
    return m ? m[1] : "";
  };
  const table = new Map([...block("SCOPES").matchAll(/\("([^"]+)",\s*"([^"]+)"\)/g)].map((m) => [m[1], m[2]]));
  const strings = (name) => [...block(name).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  return {
    table,
    payload: strings("PAYLOAD_RULES"),
    providerKeys: strings("PROVIDER_SETTINGS"),
    accessKeys: strings("ACCESS_SETTINGS"),
    inHandler: strings("IN_HANDLER_RULES"),
  };
}
const oldScopes = scopeTables(before);
const newScopes = scopeTables(repoRoot);
line();
if (!oldScopes || !newScopes) {
  line(`## Scopes: no ${SCOPES_RS} to compare (gen-upstream did not run or failed)`);
} else {
  const changedScopes = [...newScopes.table]
    .filter(([tag, scope]) => oldScopes.table.has(tag) && oldScopes.table.get(tag) !== scope)
    .map(([tag, scope]) => `${tag} ${oldScopes.table.get(tag)} → ${scope}`);
  const diff = (a, b) => [b.filter((x) => !a.includes(x)), a.filter((x) => !b.includes(x))];
  const [payloadAdded, payloadRemoved] = diff(oldScopes.payload, newScopes.payload);
  const [keysAdded, keysRemoved] = diff(oldScopes.providerKeys, newScopes.providerKeys);
  const [handlerAdded, handlerRemoved] = diff(oldScopes.inHandler, newScopes.inHandler);
  const [accessAdded, accessRemoved] = diff(oldScopes.accessKeys, newScopes.accessKeys);
  const moved = changedScopes.length + payloadAdded.length + payloadRemoved.length +
    keysAdded.length + keysRemoved.length + handlerAdded.length + handlerRemoved.length +
    accessAdded.length + accessRemoved.length;
  if (payloadAdded.length + payloadRemoved.length > 0) {
    act(`Payload scope rules moved (${[...payloadAdded, ...payloadRemoved].join(", ")}): follow them in scopes.rs from_payload.`);
  }
  line(`## Scopes (${SCOPES_RS}): ${moved === 0 ? "no scope changed" : `${moved} changes`}`);
  list("scope changed", changedScopes);
  list("payload rule added (follow it in scopes.rs from_payload)", payloadAdded);
  list("payload rule removed (drop it from scopes.rs from_payload)", payloadRemoved);
  list("providers:manage settings key added", keysAdded);
  list("providers:manage settings key removed", keysRemoved);
  list("access:write settings key added", accessAdded);
  list("access:write settings key removed", accessRemoved);
  list("in-handler scope rule added (apply it when the method is served)", handlerAdded);
  list("in-handler scope rule removed", handlerRemoved);
}

// ---- Engine commands ---------------------------------------------------------------------

/** The `type` values of the `OrchestrationV2Command` union in generated.rs. */
function commandTypes(root) {
  const text = readText(root, "crates/conn-contract/src/generated.rs");
  if (text === undefined) return undefined;
  const start = text.indexOf("    OrchestrationV2Command, \"type\",");
  if (start === -1) return undefined;
  const dispatch = text.indexOf("dispatch {", start);
  const end = text.indexOf("\n    }", dispatch);
  const body = text.slice(dispatch, end);
  return new Set([...body.matchAll(/^\s+((?:"[^"]+"\s*\|?\s*)+)=>/gm)].flatMap((m) =>
    [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])));
}
/** The command types the engine handles: the arms of `fn handler`, as the capability gate reads them. */
function engineHandled() {
  try {
    return new Set(handlerArms());
  } catch {
    return undefined;
  }
}
const oldCommands = commandTypes(before);
const newCommands = commandTypes(repoRoot);
const handled = engineHandled();
line();
if (!oldCommands || !newCommands || !handled) {
  line("## Engine commands: cannot read the command union or the engine's handler");
} else {
  const mark = (t) => (handled.has(t) ? `${t}*` : t);
  const added = [...newCommands].filter((t) => !oldCommands.has(t)).sort();
  const removed = [...oldCommands].filter((t) => !newCommands.has(t)).sort();
  const servedCount = [...newCommands].filter((t) => handled.has(t)).length;
  line(`## Engine commands: ${oldCommands.size} → ${newCommands.size} in the contract, ${servedCount} handled (* = handled; read from generated.rs)`);
  list("added", added.map(mark));
  list("removed", removed.map(mark));
  const dead = [...handled].filter((t) => !newCommands.has(t)).sort();
  list("handled but gone from the contract (cargo test engine_commands fails)", dead);
  if (dead.length) act(`Engine commands handled here but gone upstream: ${dead.join(", ")}. Follow the rename in commands/mod.rs.`);
  list("not handled (refused)", [...newCommands].filter((t) => !handled.has(t)).sort(), 60);
}

// ---- HTTP routes -------------------------------------------------------------------------

const ROUTES = "tools/upkeep/http-routes.json";
// axum writes `{*rest}` and `{id}`; HttpRouter.add writes a trailing `/*` and `:id`.
const routeKey = (method, path) =>
  `${method} ${path.replace(/\{\*[^}]+\}/g, ":*").replace(/\{([^}]+)\}/g, ":$1").replace(/\/\*$/, "/:*")}`;
// Compare paths with every parameter name dropped.
const routeShape = (key) => key.replace(/:\*|:\w+/g, ":");
/** The argument text of each `.route(...)` call, matched by bracket depth. */
function routeCalls(text) {
  const calls = [];
  let at = text.indexOf(".route(");
  while (at !== -1) {
    let depth = 0;
    let i = at + ".route".length;
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) break;
    }
    calls.push(text.slice(at + ".route(".length, i));
    at = text.indexOf(".route(", i);
  }
  return calls;
}
/** (method, path) the Conn Server serves: `.route("path", get(..).post(..))` in its sources. */
function servedRoutes() {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".rs")) {
        const text = NodeFS.readFileSync(path, "utf8").split(/\n#\[cfg\(test\)\]/)[0];
        for (const call of routeCalls(text)) {
          const m = /^\s*"([^"]+)",([\s\S]*)$/.exec(call);
          if (!m) continue;
          for (const verb of m[2].matchAll(/\b(get|post|put|patch|delete|any)\(/g)) {
            const method = verb[1].toUpperCase();
            for (const each of method === "ANY" ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : [method]) {
              found.add(routeShape(routeKey(each, m[1])));
            }
          }
        }
        // Laravel routes: `route.get("/...", ...)`, `route\n  .post("/...", ...)`, etc.
        for (const m of text.matchAll(/\broute\s*\.\s*(get|post|put|patch|delete|any|on)\(\s*"([^"]+)"/g)) {
          const verb = m[1].toUpperCase();
          const methods = verb === "ANY" || verb === "ON" ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : [verb];
          for (const each of methods) {
            found.add(routeShape(routeKey(each, m[2])));
          }
        }
      }
    }
  };
  walk(NodePath.join(repoRoot, "crates/conn-server/src"));
  return found;
}
const routesOf = (root) => readJson(root, ROUTES)?.routes?.map((r) => routeKey(r.method, r.path));
const oldRoutes = routesOf(before);
const newRoutes = routesOf(repoRoot);
line();
if (!newRoutes) {
  line(`## HTTP routes: no ${ROUTES} (gen-upstream did not run or failed)`);
} else {
  const servedHttp = servedRoutes();
  // A `*` method (HttpRouter.add("*", ...)) counts as served when any method is.
  // A trailing `/*` there matches any rest of the path, so any served route under it counts.
  const servesOne = (key) => {
    if (!key.endsWith("/:*")) return servedHttp.has(routeShape(key));
    const prefix = routeShape(key).slice(0, -1);
    return [...servedHttp].some((served) => served.startsWith(prefix));
  };
  const isServed = (key) =>
    key.startsWith("* ")
      ? ["GET", "POST", "PUT", "PATCH", "DELETE"].some((m) => servesOne(`${m}${key.slice(1)}`))
      : servesOne(key);
  const mark = (key) => (isServed(key) ? `${key}*` : key);
  const unserved = newRoutes.filter((k) => !isServed(k));
  line(`## HTTP routes: ${oldRoutes?.length ?? "?"} → ${newRoutes.length} in the T3 server, ${newRoutes.length - unserved.length} served (* = served)`);
  if (oldRoutes) {
    list("added", newRoutes.filter((k) => !oldRoutes.includes(k)).map(mark));
    list("removed", oldRoutes.filter((k) => !newRoutes.includes(k)).map(mark));
  }
  list("not served", unserved, 60);
}

// ---- Followed files ----------------------------------------------------------------------

const FOLLOWED = "tools/upkeep/followed-files.txt";
/** Parts in file order: { name, specs }. */
function followedParts() {
  const parts = [];
  for (const raw of (readText(repoRoot, FOLLOWED) ?? "").split("\n")) {
    const row = raw.trim();
    if (!row || row.startsWith("#")) continue;
    const head = /^\[(.+)\]$/.exec(row);
    if (head) parts.push({ name: head[1], specs: [] });
    else if (parts.length) parts.at(-1).specs.push(row);
  }
  return parts;
}
const NO_TESTS = [
  ":(exclude,glob)**/*.test.ts",
  ":(exclude,glob)**/*.testkit.ts",
  ":(exclude,glob)**/testkit/**",
  ":(exclude,glob)**/__fixtures__/**",
  ":(exclude,glob)**/fixtures/**",
];
line();
const parts = followedParts();
if (parts.length === 0) {
  line(`## Followed files: ${FOLLOWED} is missing or empty`);
} else {
  // A backward bump (a bisect) lists the commits it takes out.
  const backward = Number(back) > 0 && Number(commits) === 0;
  const range = backward ? `${to}..${from}` : `${from}..${to}`;
  line(`## Upstream commits per part (${FOLLOWED}; tests left out${backward ? "; backward: the commits this bump removes" : ""})`);
  const MAX_SUBJECTS = 12;
  for (const part of parts) {
    const log = git("log", "--no-merges", "--format=%h %s", range, "--", ...part.specs, ...NO_TESTS);
    if (log === undefined) {
      line(`  ${part.name}: git log failed: is the old commit in the upstream checkout's Git data?`);
      continue;
    }
    const rows = log.split("\n").filter(Boolean);
    const stat = rows.length
      ? git("diff", "--shortstat", from, to, "--", ...part.specs, ...NO_TESTS)?.trim()
      : "";
    line(`  ${part.name}: ${rows.length === 0 ? "no change" : `${rows.length} commits; ${stat}`}`);
    const proofs = {
      "crates/conn-provider-claude": ["claude conformance", "claude t3-replay"],
      "crates/conn-provider-codex": ["codex conformance"],
      "crates/conn-provider-support": ["claude conformance", "codex conformance"],
    }[part.name];
    if (proofs && rows.length > 0) {
      act(
        `${part.name} follows ${rows.length} upstream commits (listed below). Read each; a change in what the CLI is sent must show in: ` +
          proofs.map((name) => `${name} ${checkState(name)}`).join(", ") + ".",
      );
    }
    for (const row of rows.slice(0, MAX_SUBJECTS)) line(`    ${row}`);
    if (rows.length > MAX_SUBJECTS) line(`    … ${rows.length - MAX_SUBJECTS} more (git log ${range.split("..").map(short).join("..")} -- <the part's files>)`);
  }

  // New upstream source files that no part follows: a short list to read, never a failure.
  const SOURCES = ["apps/server/src", "packages/contracts/src", "packages/shared/src", "packages/provider-core/src"];
  const added = (specs) =>
    new Set((git("diff", `--diff-filter=${backward ? "D" : "A"}`, "--name-only", from, to, "--", ...specs, ...NO_TESTS) ?? "").split("\n").filter(Boolean));
  const allNew = added(SOURCES);
  const followedNew = added(parts.flatMap((p) => p.specs));
  const unmapped = [...allNew].filter((f) => !followedNew.has(f)).sort();
  line(`  ${backward ? "upstream files this bump removes" : "new upstream files"} no part follows (${unmapped.length}; add a pathspec when a part should follow one):`);
  for (const file of unmapped.slice(0, 20)) line(`    ${file}`);
  if (unmapped.length > 20) line(`    … ${unmapped.length - 20} more`);

  const at = (sha, rel) => git("show", `${sha}:${rel}`);
  const sdk = (sha) => {
    const pkg = at(sha, "apps/server/package.json");
    const lock = at(sha, "pnpm-lock.yaml");
    const spec = pkg && /"@anthropic-ai\/claude-agent-sdk":\s*"([^"]+)"/.exec(pkg)?.[1];
    const resolved = lock && /\n {2}'?@anthropic-ai\/claude-agent-sdk@([0-9][^':(]*)'?:/.exec(lock)?.[1];
    return `${spec ?? "?"} (lock ${resolved ?? "?"})`;
  };
  const codex = (sha) => {
    const text = at(sha, "apps/server/src/provider/CodexInstallation.ts");
    const versions = text ? [...new Set([...text.matchAll(/version: "([^"]+)"/g)].map((m) => m[1]))] : [];
    return versions.length ? versions.join(", ") : "?";
  };
  const hostSdk = readJson(repoRoot, "helpers/sdk-host/package.json")?.dependencies?.["@anthropic-ai/claude-agent-sdk"] ?? "?";
  const rustCodex = /TESTED_CLI_VERSION: &str = "([^"]+)"/.exec(readText(repoRoot, "crates/conn-provider-codex/src/client.rs") ?? "")?.[1] ?? "?";
  const sdkFrom = sdk(from);
  const sdkTo = sdk(to);
  const codexFrom = codex(from);
  const codexTo = codex(to);
  const sdkDiffers = !sdkTo.includes(`lock ${hostSdk})`);
  line("  Pins:");
  line(`    Claude Agent SDK: T3 ${sdkFrom} → ${sdkTo}; helpers/sdk-host pins ${hostSdk}${sdkDiffers ? "  ← differs" : ""}`);
  if (sdkDiffers) {
    act(`Claude Agent SDK: T3 locks ${sdkTo}, helpers/sdk-host pins ${hostSdk}. Move helpers/sdk-host (package.json, npm install), rerun gen-catalog, the Claude conformance check, the T3 replay and --capture.`);
  }
  // T3 manages one Codex version; the crate names the newest version whose schema was checked.
  line(`    Codex CLI (T3 managed): ${codexFrom} → ${codexTo}${codexFrom !== codexTo ? "  ← moved" : ""}; conn-provider-codex TESTED_CLI_VERSION ${rustCodex}`);
  if (codexFrom !== codexTo) {
    act(`T3 moved its managed Codex CLI ${codexFrom} → ${codexTo}. Check the new app-server schema against conn-provider-codex and update TESTED_CLI_VERSION.`);
  }
}

// ---- Reference events --------------------------------------------------------------------

const referenceFile = option("--reference-events");
line();
if (referenceFile === undefined) {
  line("## Reference events (provider testdata/ts): not regenerated (follow-conn.sh --capture)");
} else {
  const rows = NodeFS.existsSync(referenceFile)
    ? NodeFS.readFileSync(referenceFile, "utf8").split("\n").filter(Boolean)
    : [];
  const moved = rows.filter((r) => /^(changed|added|removed) /.test(r));
  line(`## Reference events (provider testdata/ts): ${rows.length === 0 ? "capture failed (see the log)" : `${moved.length} changed`}`);
  for (const row of moved) line(`  ${row}`);
  if (moved.length) {
    act(`${moved.length} reference event files changed (listed under Reference events). cargo test replays the providers against them; read the diff before you commit.`);
  }
}

// ---- Coverage ----------------------------------------------------------------------------

line();
const all = allMethods;
const missing = all.filter((m) => !registered.has(m.tag));
const servedCount = all.length - missing.length;
const binaryLine = await binaryCoverage(option("--binary"));
line(`## Coverage: ${binaryLine ?? `${servedCount} of ${all.length} methods (from the sources; no binary run)`}`);
const binaryServed = binaryLine && countOf(binaryLine);
if (binaryLine && binaryServed !== servedCount) {
  line(`  WARNING: the sources register ${servedCount}, the binary says ${binaryServed}; the list below may be off.`);
}
const unservedNew = addedMethods.filter((t) => !registered.has(t));
list("new in this bump and not served", unservedNew);
const areas = new Map();
for (const m of missing) {
  const dot = m.tag.indexOf(".");
  const area = dot === -1 ? "(no area)" : m.tag.slice(0, dot);
  const name = dot === -1 ? m.tag : m.tag.slice(dot + 1);
  areas.set(area, [...(areas.get(area) ?? []), name + (m.stream ? "*" : "")]);
}
line(`  not served, by area (${missing.length}; * = stream):`);
for (const [area, tags] of [...areas].sort(([a], [b]) => (a < b ? -1 : 1))) {
  line(`    ${area} (${tags.length}): ${tags.join(", ")}`);
}
const servedRemoved = registeredTags(new Set(removedMethods));
if (servedRemoved.size) {
  line(`  served but removed from the contract (the server panics at start): ${[...servedRemoved].join(", ")}`);
  act(`Served methods removed from the contract (the server panics at start): ${[...servedRemoved].join(", ")}.`);
}

const summary = [
  "",
  "## What to do",
  ...(todo.length === 0
    ? ["  Nothing beyond reading the lists below: no red check, no served shape change, no provider file moved."]
    : todo.map((t) => `  - ${t}`)),
];
console.log([...out.slice(0, headerEnd), ...summary, ...out.slice(headerEnd)].join("\n"));
