// oxlint-disable effecttsgo/node-builtin-import -- file descriptor checks, O_NOFOLLOW and fsync must target the same open file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
// oxlint-enable effecttsgo/node-builtin-import
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";

type Row = {
  sequence: number;
  profile_id: string;
  thread_id: string;
  kind: string;
  source_id: string;
  stamp: string;
  text: string | null;
};
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

// Never render Markdown provided by a conversation as embeds or active links.
function filtered(text: string) {
  if (
    /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:bearer|authorization|cookie|password|passwd|api[_-]?key|token|secret)\b|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}|[A-Za-z0-9_-]{40,}/iu.test(
      text,
    )
  ) {
    return "[sensitive message omitted]";
  }
  return text
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, "[email]")
    .replace(/https?:\/\/\S+/giu, "[url]")
    .replace(/\+?\d[\d ().-]{8,}\d/gu, "[phone]")
    .replaceAll("\r", "")
    .split("\n")
    .map((line) => "    " + line)
    .join("\n");
}

async function append(stateDir: string, row: Row) {
  let dir = await NodeFSP.realpath(stateDir);
  for (const part of ["Vault", "Profiles", digest(row.profile_id), "Sessions"]) {
    dir = NodePath.join(dir, part);
    await NodeFSP.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await NodeFSP.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await NodeFSP.realpath(dir)) !== dir)
      throw new Error("Unsafe vault directory");
  }
  const id = digest(row.thread_id);
  const path = NodePath.join(dir, id + ".md");
  const header = "<!-- OCEV generated session " + id + " -->\n";
  const key = digest(
    [row.profile_id, row.thread_id, row.source_id, row.kind, row.stamp].join("\0"),
  );
  const end = "<!-- ocev:" + key + " -->\n";
  const stamp = row.stamp.replace(/[^0-9T:.Z+-]/gu, "");
  const block =
    "\n## " +
    stamp +
    " · " +
    row.kind +
    "\n\n" +
    (row.text === null ? "" : filtered(row.text) + "\n\n") +
    end;
  const flags =
    NodeFS.constants.O_RDWR | NodeFS.constants.O_APPEND | (NodeFS.constants.O_NOFOLLOW ?? 0);
  const file = await NodeFSP.open(
    path,
    flags | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
    0o600,
  ).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error("Unsafe vault file");
    return NodeFSP.open(path, flags);
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (await NodeFSP.realpath(path)) !== path)
      throw new Error("Unsafe vault target");
    // Only append to files with our header and a complete receipt at the end.
    const head = Buffer.alloc(header.length);
    const tail = Buffer.alloc(Math.min(stat.size, end.length));
    await file.read(head, 0, head.length, 0);
    await file.read(tail, 0, tail.length, stat.size - tail.length);
    if (
      stat.size &&
      (head.toString() !== header || !/^<!-- ocev:[a-f0-9]{64} -->\n$/u.test(tail.toString()))
    )
      throw new Error("Vault note edited");
    if (tail.toString() !== end) await file.appendFile((stat.size ? "" : header) + block);
    await file.sync();
  } finally {
    await file.close();
  }
}

// The first unfinished event per thread blocks later events, including after a crash
// between syncing Markdown and acknowledging SQLite. A failed note cannot block other threads.
export const flush = Effect.fn("VaultWriter.flush")(function* (stateDir: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Row>`
    SELECT q.*,json_extract(m.payload_json,'$.text') AS text
    FROM vault_outbox q JOIN workspace_profiles p ON p.id=q.profile_id
    JOIN workspace_profile_threads w ON w.thread_id=q.thread_id AND w.profile_id=q.profile_id
    LEFT JOIN orchestration_v2_projection_messages m ON q.kind IN ('user','assistant')
      AND m.message_id=q.source_id AND m.thread_id=q.thread_id AND m.role=q.kind AND m.streaming=0
    WHERE q.next_try BETWEEN 0 AND unixepoch() AND p.archived=0
      AND json_extract(p.settings_json,'$.obsidianEnabled')=1
      AND NOT EXISTS(SELECT 1 FROM vault_outbox prev WHERE prev.thread_id=q.thread_id
        AND prev.sequence<q.sequence AND prev.next_try>=0)
    ORDER BY q.sequence LIMIT 16`;
  for (const row of rows) {
    const ok = yield* Effect.tryPromise({
      try: () => append(stateDir, row),
      catch: () => "VaultWriteFailed" as const,
    }).pipe(Effect.isSuccess);
    if (ok) yield* sql`UPDATE vault_outbox SET next_try=-1 WHERE sequence=${row.sequence}`;
    else
      yield* sql`UPDATE vault_outbox SET attempts=attempts+1,
      next_try=unixepoch()+min(3600,5*(1<<min(attempts,10))) WHERE sequence=${row.sequence}`;
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    yield* flush(stateDir).pipe(
      Effect.catch(() => Effect.logWarning("Vault outbox unavailable; retrying")),
      Effect.andThen(Effect.sleep("2 seconds")),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
