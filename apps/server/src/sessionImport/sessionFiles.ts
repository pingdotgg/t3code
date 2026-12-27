// Inspired by stablyai/orca (MIT) https://github.com/stablyai/orca
// oxlint-disable effecttsgo/node-builtin-import -- SQLite immutable mode never creates a journal in the provider store.
import * as DateTime from "effect/DateTime";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ExternalCliProvider } from "@t3tools/contracts/sessionImport";
import { children, regularFile, readBounded } from "../provider/providerFiles.ts";
import {
  parseAgentSessionTranscript,
  type AgentSessionThreadMessage,
} from "../project/AgentSessionScanner.ts";

interface Transcript {
  provider: ExternalCliProvider;
  sessionId: string;
  title: string;
  updatedAt: string;
  model: string | null;
  cwd: string;
  sizeBytes: number;
  messages: readonly AgentSessionThreadMessage[];
  messageCount: number;
  truncated: boolean;
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
function json(line: string) {
  try {
    return record(JSON.parse(line));
  } catch {
    return {};
  }
}
function string(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
const validId = (id: string) => /^[\w.:-]{1,256}$/.test(id) && id !== "." && id !== "..";
const time = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 8.64e15
    ? value
    : fallback;

async function filesAt(root: string, depth: number, extension: string) {
  let dirs = [root];
  for (let i = 0; i < depth; i++) {
    const next: string[] = [];
    for (const dir of dirs) {
      next.push(...(await children(dir, true)));
      if (next.length >= 512) break;
    }
    dirs = next.sort().reverse().slice(0, 512);
  }
  const files = [];
  for (const dir of dirs) {
    for (const file of await children(dir, false, 2048)) {
      if (!file.endsWith(extension)) continue;
      const info = await regularFile(file).catch(() => null);
      if (info) files.push({ file, info });
      if (files.length >= 2048) break;
    }
    if (files.length >= 2048) break;
  }
  return files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
}

async function jsonLines(home: string, provider: "claude" | "codex", wanted?: string) {
  const claude = provider === "claude";
  const source = claude ? "claudeAgent" : "codex";
  const files = await filesAt(
    NodePath.join(home, claude ? ".claude/projects" : ".codex/sessions"),
    claude ? 1 : 3,
    ".jsonl",
  );
  const result: Transcript[] = [];
  let remaining = 48 * 1024 * 1024;
  for (const { file } of files.slice(0, 400)) {
    if (remaining <= 0) break;
    const limit = Math.min(remaining, 512 * 1024);
    const data = await readBounded(file, limit, true).catch(() => null);
    if (!data) continue;
    remaining -= Math.min(limit, data.info.size);
    const lines = data.text.split("\n", 20001);
    let cwd = "";
    for (const line of lines.slice(0, 100)) {
      const row = json(line);
      cwd = string(row.cwd) || string(record(row.payload).cwd);
      if (cwd) break;
    }
    if (!NodePath.isAbsolute(cwd) || cwd.length > 4096) continue;
    let thread = parseAgentSessionTranscript(
      {
        source,
        providerInstanceId: ProviderInstanceId.make(source),
        fallbackSessionId: NodePath.basename(file, ".jsonl"),
        lastActiveAtMs: data.info.mtimeMs,
        contents: data.text,
      },
      lines,
    );
    if (
      !thread ||
      !validId(thread.providerSessionId) ||
      (wanted && thread.providerSessionId !== wanted)
    )
      continue;
    let sampled = limit;
    if (wanted && data.info.size > limit) {
      sampled = 8 * 1024 * 1024;
      const full = await readBounded(file, sampled, true).catch(() => null);
      if (!full || full.info.ino !== data.info.ino || full.info.mtimeMs !== data.info.mtimeMs)
        continue;
      const expanded = parseAgentSessionTranscript({
        source,
        providerInstanceId: thread.providerInstanceId,
        fallbackSessionId: NodePath.basename(file, ".jsonl"),
        lastActiveAtMs: full.info.mtimeMs,
        contents: full.text,
      });
      if (expanded?.providerSessionId !== wanted) continue;
      thread = expanded;
    }
    result.push({
      provider,
      sessionId: thread.providerSessionId,
      cwd,
      title: thread.title.slice(0, 256),
      model: thread.model?.slice(0, 256) ?? null,
      sizeBytes: data.info.size,
      updatedAt: thread.updatedAt,
      messages: wanted ? thread.messages : thread.messages.slice(-1),
      messageCount: thread.messages.length + thread.omittedMessageCount,
      truncated:
        data.info.size > sampled ||
        thread.omittedMessageCount > 0 ||
        (!wanted && lines.length > 20000),
    });
    if (wanted) break;
  }
  return result;
}

function openCodeSession(
  row: Record<string, unknown>,
  messages: AgentSessionThreadMessage[],
  model: string | null,
  sizeBytes: number,
  mtime: number,
): Transcript | null {
  const sessionId = string(row.id);
  const cwd = string(row.directory);
  if (!validId(sessionId) || !NodePath.isAbsolute(cwd) || cwd.length > 4096 || !messages.length)
    return null;
  return {
    provider: "opencode",
    sessionId,
    title: (string(row.title) || messages[0]!.text).slice(0, 256),
    cwd,
    model: model?.slice(0, 256) ?? null,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(time(record(row.time).updated, mtime))),
    sizeBytes,
    messages,
    messageCount: messages.length,
    truncated: messages.length >= 200,
  };
}
async function openCodeDatabase(root: string, wanted?: string) {
  const file = NodePath.join(root, "opencode.db");
  await regularFile(file);
  const db = new NodeSqlite.DatabaseSync(NodeURL.pathToFileURL(file).href + "?immutable=1", {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY");
    const sessions = db
      .prepare(
        "SELECT id, substr(directory,1,4096) directory, substr(title,1,256) title, time_updated FROM session WHERE parent_id IS NULL AND length(id)<=256 AND (? IS NULL OR id=?) ORDER BY time_updated DESC LIMIT 200",
      )
      .all(wanted ?? null, wanted ?? null);
    const parts =
      db.prepare(`SELECT m.id, m.time_created, substr(m.data,1,65536) message, substr(p.data,1,131072) part, length(p.data) bytes
  FROM message m JOIN part p ON p.message_id=m.id WHERE m.session_id=? AND p.session_id=m.session_id
  ORDER BY m.time_created DESC,p.id DESC LIMIT 500`);
    const results: Transcript[] = [];
    let remaining = 32 * 1024 * 1024;
    for (const row of sessions) {
      const messages = new Map<string, AgentSessionThreadMessage>();
      let model: string | null = null;
      let size = 0;
      for (const field of parts.iterate(row.id!)) {
        remaining -= String(field.message).length + String(field.part).length;
        if (remaining < 0) break;
        size += Number(field.bytes);
        const part = json(String(field.part));
        const message = json(String(field.message));
        const role = message.role;
        if (part.type !== "text" || !string(part.text) || (role !== "user" && role !== "assistant"))
          continue;
        model ??= string(message.modelID) || null;
        const key = String(field.id);
        messages.set(key, {
          role,
          text: (string(part.text) + "\n" + (messages.get(key)?.text ?? ""))
            .trim()
            .slice(0, 100000),
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(time(field.time_created, 0))),
        });
        if (messages.size >= 200) break;
      }
      const session = openCodeSession(
        row,
        [...messages.values()].reverse(),
        model,
        size,
        time(row.time_updated, 0),
      );
      if (session)
        results.push(wanted ? session : { ...session, messages: session.messages.slice(-1) });
      if (remaining <= 0) break;
    }
    return results;
  } finally {
    db.close();
  }
}
async function openCodeFiles(root: string, wanted?: string) {
  const results: Transcript[] = [];
  const files = await filesAt(NodePath.join(root, "session"), 1, ".json");
  let remaining = 4096;
  let budget = 32 * 1024 * 1024;
  const read = async (file: string) => {
    if (--remaining < 0 || budget <= 0) return {};
    const data = await readBounded(file, 128 * 1024).catch(() => null);
    budget -= data?.text.length ?? 0;
    return json(data?.text ?? "");
  };
  for (const { file, info } of files.slice(0, 200)) {
    const row = await read(file);
    const id = string(row.id);
    if (!validId(id) || (wanted && wanted !== id) || row.parentID) continue;
    const messages: AgentSessionThreadMessage[] = [];
    let model: string | null = null;
    let size = info.size;
    for (const msgFile of (await children(NodePath.join(root, "message", id), false))
      .sort()
      .slice(-200)) {
      if (!msgFile.endsWith(".json")) continue;
      const message = await read(msgFile);
      const role = message.role;
      const mid = string(message.id);
      if (!validId(mid) || message.sessionID !== id || (role !== "user" && role !== "assistant"))
        continue;
      model = string(message.modelID) || model;
      let text = "";
      for (const partFile of (
        await children(NodePath.join(root, "part", mid), false, 100)
      ).sort()) {
        if (!partFile.endsWith(".json")) continue;
        const part = await read(partFile);
        if (part.type === "text" && part.sessionID === id && part.messageID === mid)
          text += string(part.text) + "\n";
      }
      size += Buffer.byteLength(text);
      if (text.trim())
        messages.push({
          role,
          text: text.trim().slice(0, 100000),
          createdAt: DateTime.formatIso(
            DateTime.makeUnsafe(time(record(message.time).created, info.mtimeMs)),
          ),
        });
    }
    const session = openCodeSession(row, messages, model, size, info.mtimeMs);
    if (session)
      results.push(wanted ? session : { ...session, messages: session.messages.slice(-1) });
    if (remaining <= 0 || budget <= 0) break;
  }
  return results;
}

export async function scanSessions(home: string, provider?: ExternalCliProvider, wanted?: string) {
  const root = NodePath.join(home, ".local/share/opencode");
  const scans = [
    ...(["claude", "codex"] as const)
      .filter((p) => !provider || provider === p)
      .map((p) => jsonLines(home, p, wanted)),
    ...(!provider || provider === "opencode"
      ? [openCodeDatabase(root, wanted), openCodeFiles(NodePath.join(root, "storage"), wanted)]
      : []),
  ];
  const results = (await Promise.all(scans.map((scan) => scan.catch(() => []))))
    .flat()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const seen = new Set<string>();
  return results.filter((s) => {
    const key = s.provider + ":" + s.sessionId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
