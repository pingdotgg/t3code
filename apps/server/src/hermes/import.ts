// oxlint-disable effecttsgo/node-builtin-import -- offline CLI uses synchronous file checks and a read-only immutable SQLite snapshot.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as YAML from "yaml";
import * as Schema from "effect/Schema";
import { defaultProfileSettings, ProfileSettings } from "@t3tools/contracts/profiles";
import { normalizeMemory, sensitive, validMemory } from "../memory/memoryText.ts";

type Archive = {
  kind:
    | "session"
    | "user"
    | "assistant"
    | "summary"
    | "project"
    | "skill"
    | "mcp"
    | "soul"
    | "task";
  source: string;
  body: string;
  at?: number;
};

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJobs = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      jobs: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optional(Schema.NullOr(Schema.String)),
          last_status: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);
const settings = Schema.encodeSync(Schema.fromJsonString(ProfileSettings));
const digest = (data: string) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const safe = (s: string) =>
  !sensitive.test(s.normalize("NFKC")) &&
  !/(?:\$\{|\x00|(?:secret|token|password|api[ _-]?key|credential|authorization|비밀번호|토큰)\b|[A-Za-z0-9_-]{24,}|\b\S+@\S+\.\S+)/iu.test(
    s,
  );
const identifier = (s: unknown) =>
  typeof s === "string" && /^[\p{L}\p{N}_.:/ -]{1,100}$/u.test(s) && safe(s) ? s.trim() : "";
const record = (data: unknown): Record<string, unknown> =>
  data !== null && typeof data === "object" && !Array.isArray(data)
    ? Object.fromEntries(Object.entries(data))
    : {};

function inspect(path: string, directory = false) {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    NodePath.relative(path, NodeFS.realpathSync.native(path)) !== ""
  )
    throw new Error("Unsafe file.");
  return stat;
}

function read(path: string) {
  const stat = inspect(path);
  if (!stat) return "";
  if (stat.size > 512 * 1024) throw new Error("File too large.");
  return NodeFS.readFileSync(path, "utf8");
}

function list(path: string) {
  if (!inspect(path, true)) return [];
  const names = NodeFS.readdirSync(path).sort();
  if (names.length > 2048) throw new Error("Too many files.");
  return names;
}

function history(path: string, push: (item: Archive) => void) {
  if (!inspect(path)) return;
  if (["-wal", "-journal"].some((ext) => NodeFS.lstatSync(path + ext, { throwIfNoEntry: false })))
    throw new Error("Use a checkpointed Hermes snapshot.");
  const db = new NodeSqlite.DatabaseSync(NodeURL.pathToFileURL(path).href + "?immutable=1", {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const cols = (table: string) =>
      new Set(
        db
          .prepare("SELECT name FROM pragma_table_info(?)")
          .all(table)
          .map((row) => row.name),
      );
    const sessions = cols("sessions");
    const messages = cols("messages");
    const selected = ["title", "cwd", "git_repo_root"].filter((field) => sessions.has(field));
    const query =
      "SELECT id, started_at" +
      selected.map((key) => ", " + key).join("") +
      " FROM sessions ORDER BY id LIMIT 5001";
    const seen = new Set<string>();
    for (const row of db.prepare(query).iterate()) {
      if (seen.size >= 5000) throw new Error("Too many sessions.");
      const key = digest(String(row.id));
      seen.add(key);
      push({
        kind: "session",
        source: key,
        body: typeof row.title === "string" ? row.title || "Hermes" : "Hermes",
        at: Number(row.started_at),
      });
      const project = row.git_repo_root ?? row.cwd;
      if (typeof project === "string" && project)
        push({
          kind: "project",
          source: key,
          body: project.split(/[\\/]/u).filter(Boolean).at(-1) ?? "",
        });
    }
    const summary = messages.has("_compressed_summary") ? "_compressed_summary" : "0";
    const active = messages.has("active") ? "active=1 AND " : "";
    for (const row of db
      .prepare(`SELECT id,session_id,role,content,timestamp,${summary} AS summary
      FROM messages WHERE ${active}role IN ('user','assistant') ORDER BY id LIMIT 50001`)
      .iterate()) {
      const key = digest(String(row.session_id));
      if (!seen.has(key) || typeof row.content !== "string") continue;
      push({
        kind: row.summary === 1 ? "summary" : row.role === "user" ? "user" : "assistant",
        source: key + "/" + String(Number(row.id)),
        body: row.content,
        at: Number(row.timestamp),
      });
    }
  } finally {
    db.close();
  }
}

function plan(home: string, includeContent: boolean) {
  let bytes = 0;
  let count = 0;
  let skillPaths = 0;
  const roots = [{ name: "Hermes", dir: home }];
  const profiles = NodePath.join(home, "profiles");
  for (const name of list(profiles)) {
    const dir = NodePath.join(profiles, name);
    if (!NodeFS.lstatSync(dir).isDirectory()) continue;
    if (!identifier(name) || name !== name.trim() || !inspect(dir, true))
      throw new Error("Invalid profile.");
    roots.push({ name, dir });
  }
  if (roots.length > 128) throw new Error("Too many profiles.");
  return roots.flatMap(({ name, dir }) => {
    if (
      !["config.yaml", "profile.yaml", "SOUL.md", "state.db", ".env", "auth.json"].some((file) =>
        NodeFS.lstatSync(NodePath.join(dir, file), { throwIfNoEntry: false }),
      )
    )
      return [];
    const raw = read(NodePath.join(dir, "config.yaml"));
    const doc = YAML.parseDocument(raw, { schema: "core", logLevel: "silent" });
    if (doc.errors.length || doc.warnings.length) throw new Error("Invalid YAML.");
    const config = record(doc.toJS({ maxAliasCount: 0 }));
    const model = record(config.model);
    const archive: Archive[] = [];
    const notes = new Map<string, { source: string; text: string }>();
    let skipped = 0;
    const push = (item: Archive) => {
      if (++count > 50000) throw new Error("Too many records.");
      if (
        !item.body.trim() ||
        item.body.length > 16384 ||
        !safe(item.body) ||
        /^[[{]/u.test(item.body.trim()) ||
        (item.at !== undefined && !Number.isFinite(item.at))
      ) {
        skipped++;
        return;
      }
      bytes += Buffer.byteLength(item.body);
      if (bytes > 16 * 1024 * 1024) throw new Error("Archive too large.");
      archive.push(item);
    };
    for (const item of Object.keys(record(config.mcp_servers)).sort()) {
      push({ kind: "mcp", source: digest(item), body: identifier(item) });
    }
    const skills = (path: string, depth: number) => {
      for (const item of list(path)) {
        if (++skillPaths > 50000) throw new Error("Too many skill paths.");
        const child = NodePath.join(path, item);
        if (item === "SKILL.md" && inspect(child))
          push({
            kind: "skill",
            source: digest(NodePath.relative(dir, child)),
            body: identifier(NodePath.basename(path)),
          });
        else if (depth && !item.startsWith(".") && NodeFS.lstatSync(child).isDirectory())
          skills(child, depth - 1);
      }
    };
    skills(NodePath.join(dir, "skills"), 3);
    if (includeContent) {
      const cron = NodePath.join(dir, "cron");
      const jobs = inspect(cron, true) ? read(NodePath.join(cron, "jobs.json")) : "";
      if (jobs) {
        for (const task of decodeJobs(jobs).jobs) {
          const title = identifier(task.name);
          const status =
            task.last_status &&
            ["ok", "error", "delivery_failed", "unknown"].includes(task.last_status)
              ? task.last_status
              : "unknown";
          push({
            kind: "task",
            source: digest(task.id),
            body: title ? `${title} (${status})` : "",
          });
        }
      }
      const soul = read(NodePath.join(dir, "SOUL.md"));
      if (soul) push({ kind: "soul", source: "SOUL.md", body: soul });
      const memories = NodePath.join(dir, "memories");
      if (inspect(memories, true)) {
        for (const file of ["MEMORY.md", "USER.md"]) {
          const content = read(NodePath.join(memories, file));
          if (!safe(content)) {
            skipped++;
            continue;
          }
          for (const [i, note] of content.split(/^§\s*$/mu).entries()) {
            const text = note.trim();
            if (!text) continue;
            if (!validMemory(text)) {
              skipped++;
              continue;
            }
            if (++count > 50000 || (bytes += Buffer.byteLength(text)) > 16 * 1024 * 1024)
              throw new Error("Archive too large.");
            notes.set(normalizeMemory(text), { source: file + "#" + i, text });
          }
        }
      }
      history(NodePath.join(dir, "state.db"), push);
    }
    return [
      {
        name,
        id: "hermes-" + digest(dir === home ? "." : "profiles/" + name).slice(0, 32),
        provider: identifier(model.provider),
        model: identifier(typeof config.model === "string" ? config.model : model.default),
        notes: [...notes.values()],
        archive,
        skipped,
      },
    ];
  });
}

export function importHermes(args: string[]) {
  const { values } = NodeUtil.parseArgs({
    args,
    options: {
      home: { type: "string" },
      database: { type: "string" },
      apply: { type: "string" },
      "include-content": { type: "boolean" },
    },
  });
  if (!values.home || !values.database) throw new Error("Provide --home and --database.");
  const home = NodePath.resolve(values.home);
  const target = NodePath.resolve(values.database);
  const relative = NodePath.relative(home, target);
  if (
    !inspect(home, true) ||
    !inspect(target) ||
    !(NodePath.isAbsolute(relative) || relative.startsWith(".." + NodePath.sep)) ||
    ["-wal", "-shm", "-journal"].some((ext) =>
      NodeFS.lstatSync(target + ext, { throwIfNoEntry: false }),
    )
  )
    throw new Error("Use separate, offline paths.");
  const profiles = plan(home, !!values["include-content"]);
  if (!profiles.length) throw new Error("No profiles.");
  const review = digest(encode({ target, profiles }));
  if (values.apply !== undefined && values.apply !== review) throw new Error("Preview changed.");
  const db =
    values.apply === undefined
      ? new NodeSqlite.DatabaseSync(NodeURL.pathToFileURL(target).href + "?immutable=1", {
          readOnly: true,
        })
      : new NodeSqlite.DatabaseSync(target);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
    const migrations = db
      .prepare("SELECT name FROM effect_sql_migrations WHERE migration_id=194")
      .get();
    if (migrations?.name !== "HermesArchive") throw new Error("Migrate OCEV first.");
    const report = profiles.map(({ id, name, provider, model, notes, archive, skipped }) => ({
      name,
      provider,
      model,
      notes: notes.length,
      skipped,
      archive: Object.fromEntries(
        [...new Set(archive.map((a) => a.kind))].map((kind) => [
          kind,
          archive.filter((a) => a.kind === kind).length,
        ]),
      ),
      conflict:
        !!db
          .prepare("SELECT 1 FROM workspace_profiles WHERE id=? OR name=? COLLATE NOCASE")
          .get(id, name) ||
        profiles.filter((p) => p.name.toLowerCase() === name.toLowerCase()).length > 1,
    }));
    if (values.apply === undefined) return { mode: "preview", review, profiles: report } as const;
    if (report.some((p) => p.conflict)) throw new Error("Existing profile.");
    const backup = target + ".pre-hermes-" + NodeCrypto.randomUUID() + ".sqlite";
    db.prepare("VACUUM INTO ?").run(backup);
    db.exec("BEGIN IMMEDIATE");
    const add = db.prepare(`INSERT INTO workspace_profiles(id,name,settings_json,position)
      SELECT ?,?,?,max(position)+1 FROM workspace_profiles`);
    const note = db.prepare(`INSERT INTO profile_memory_entries
      (id,profile_id,text,normalized_text,source_thread_id,source_message_id,created_at,updated_at)
      VALUES (lower(hex(randomblob(16))),?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
    const save = db.prepare(
      "INSERT INTO hermes_archive(profile_id,kind,source_id,body,recorded_at) VALUES (?,?,?,?,?)",
    );
    for (const profile of profiles) {
      const { id, name, provider, model } = profile;
      add.run(
        id,
        name,
        settings({ ...defaultProfileSettings, provider, model, memoryEnabled: false }),
      );
      for (const { text, source } of profile.notes) {
        note.run(id, text, normalizeMemory(text), "hermes:" + id, source);
      }
      for (const item of profile.archive)
        save.run(id, item.kind, item.source, item.body, item.at ?? null);
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid references.");
    db.exec("COMMIT");
    return { mode: "applied", profiles: report } as const;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

if (import.meta.main) {
  try {
    process.stdout.write(encode(importHermes(process.argv.slice(2))) + "\n");
  } catch {
    process.stderr.write(
      "Hermes import refused. Check offline snapshots, schema, file safety, names, limits and review digest.\n",
    );
    process.exitCode = 1;
  }
}
