import * as NodeSqlite from "node:sqlite";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- standalone read-only exporter, independent of the owning T3 runtime.
import * as NodeFS from "node:fs";
import type { Import, Post } from "./domain.ts";

function string(value: unknown) {
  return typeof value === "string" ? value : null;
}

export function readScout(path: string): Import {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const result: {
      source: string;
      contacts: Import["contacts"][number][];
      leads: Import["leads"][number][];
      seenPostIds: string[];
    } = {
      source: "Frame Reply Scout read-only export",
      contacts: [],
      leads: [],
      seenPostIds: [],
    };
    for (const row of db.prepare("SELECT * FROM posts").all()) {
      const handle = string(row.author);
      const postId = string(row.id);
      if (handle === null || postId === null)
        throw new Error("Scout contains a post without an identity; import aborted");
      const post: Post = {
        id: postId,
        authorId: string(row.author_id),
        handle,
        text: string(row.text) ?? "",
        language: null,
        createdAt: string(row.created_at) ?? "",
        rootAuthorId: null,
        rootHandle: null,
        lane: "outreach",
      };
      const status = string(row.status) ?? "unknown";
      result.leads.push({ post, status, text: string(row.sent_text) ?? string(row.draft) });
      if (["sent", "sending", "unknown", "failed"].includes(status)) {
        result.contacts.push({
          id: post.authorId,
          handle,
          reason: `Scout ${status}; may already have contacted`,
          source: "scout posts",
        });
      }
    }
    for (const row of db.prepare("SELECT author FROM contacted").all()) {
      const handle = string(row.author);
      if (handle !== null)
        result.contacts.push({
          id: null,
          handle,
          reason: "previously contacted",
          source: "scout contacted",
        });
    }
    for (const row of db.prepare("SELECT key FROM reserved").all()) {
      const key = string(row.key);
      if (key?.startsWith("id:"))
        result.contacts.push({
          id: key.slice(3),
          handle: null,
          reason: "reserved by Scout",
          source: "scout reserved",
        });
      else if (key?.startsWith("h:"))
        result.contacts.push({
          id: null,
          handle: key.slice(2),
          reason: "reserved by Scout",
          source: "scout reserved",
        });
      else throw new Error("Unrecognized Scout reservation; import aborted");
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

export function readSeenWindow(path: string): Import {
  const data: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  if (
    data === null ||
    typeof data !== "object" ||
    !("seen_post_ids" in data) ||
    !Array.isArray(data.seen_post_ids) ||
    !data.seen_post_ids.every((id) => typeof id === "string" && /^\d+$/.test(id))
  ) {
    throw new Error(
      "Expected { seen_post_ids: string[] }; normalize the old script's export explicitly",
    );
  }
  return {
    source: "response script seen IDs (cursor not trusted)",
    contacts: [],
    leads: [],
    seenPostIds: data.seen_post_ids,
  };
}

if (import.meta.main) {
  const [mode, path] = process.argv.slice(2);
  if (path === undefined || (mode !== "scout" && mode !== "seen"))
    throw new Error("Usage: node scout-import.ts <scout|seen> <read-only source file>");
  const result = mode === "scout" ? readScout(path) : readSeenWindow(path);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
