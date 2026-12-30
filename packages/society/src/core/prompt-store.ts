import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  PROMPT_META,
  PROMPT_NAMES,
  isPromptName,
  makeId,
  type PromptChange,
  type PromptChangeSummary,
  type PromptInfo,
  type PromptMeta,
  type PromptName,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyStore } from "./store.ts";

/**
 * Manages built-in prompts and user/agent overrides in `<dataDir>/prompts/`, recording every edit
 * (including hand edits on disk as `by: "disk"`) with before/after text in `prompt_changes`.
 */

/** The bundled prompts that ship beside `src/core/`. */
export const DEFAULT_BUNDLED_PROMPTS_DIR = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../prompts",
);

declare const __T3CODE_SOCIETY_PROMPTS__: Record<string, string> | undefined;

// Bundled server builds (desktop app.asar / CLI) have no source tree; vp pack embeds the prompts.
const EMBEDDED_BUNDLED_PROMPTS =
  typeof __T3CODE_SOCIETY_PROMPTS__ === "undefined" ? undefined : __T3CODE_SOCIETY_PROMPTS__;

export interface PromptStoreOptions {
  readonly dataDir: string;
  readonly bundledDir?: string | undefined;
  readonly onAgentPromptWrite?: ((agentId: string, change: PromptChange) => void) | undefined;
}

interface PromptChangeRow {
  id: string;
  name: string;
  action: string;
  by: string;
  note: string;
  before: string;
  after: string;
  before_builtin: number;
  after_builtin: number;
  at: string;
}

function toChange(row: PromptChangeRow): PromptChange {
  return {
    id: row.id,
    name: row.name,
    action: row.action as PromptChange["action"],
    by: row.by,
    note: row.note,
    before: row.before,
    after: row.after,
    before_builtin: Boolean(row.before_builtin),
    after_builtin: Boolean(row.after_builtin),
    at: row.at,
  };
}

function summarize(change: PromptChange): PromptChangeSummary {
  return {
    id: change.id,
    name: change.name,
    action: change.action,
    by: change.by,
    note: change.note,
    before_builtin: change.before_builtin,
    after_builtin: change.after_builtin,
    at: change.at,
  };
}

const META_BY_NAME = new Map<string, PromptMeta>(PROMPT_META.map((meta) => [meta.name, meta]));

export class PromptStore {
  readonly promptsDir: string;

  readonly #store: SocietyStore;
  readonly #events: SocietyEventBus;
  readonly #bundledDir: string;
  readonly #hasCustomBundledDir: boolean;
  readonly #options: PromptStoreOptions;
  /** Overrides kept in memory when there is no data directory (tests and ephemeral engines). */
  readonly #memoryOverrides = new Map<string, string>();

  constructor(store: SocietyStore, events: SocietyEventBus, options: PromptStoreOptions) {
    this.#store = store;
    this.#events = events;
    this.#options = options;
    this.#hasCustomBundledDir = options.bundledDir !== undefined;
    this.#bundledDir = options.bundledDir ?? DEFAULT_BUNDLED_PROMPTS_DIR;
    this.promptsDir = options.dataDir === "" ? "" : NodePath.join(options.dataDir, "prompts");
  }

  /** Every known prompt name, in the fixed display order. */
  names(): PromptName[] {
    return [...PROMPT_NAMES];
  }

  list(): PromptInfo[] {
    return PROMPT_NAMES.map((name) => this.get(name));
  }

  get(name: string): PromptInfo {
    const valid = this.#requireName(name);
    const meta = META_BY_NAME.get(valid) ?? {
      name: valid,
      title: valid,
      governs: "",
      scope: "all" as const,
    };
    const current = this.#current(valid);
    const last = this.#last(valid);
    return {
      name: valid,
      title: meta.title,
      governs: meta.governs,
      scope: meta.scope,
      text: current.text,
      builtin: this.builtin(valid),
      changed: current.changed,
      last_change: last ? summarize(last) : null,
    };
  }

  /** The built-in prompt as shipped, whatever the current override is. */
  builtin(name: string): string {
    const valid = this.#requireName(name);
    if (!this.#hasCustomBundledDir) {
      const embedded = EMBEDDED_BUNDLED_PROMPTS?.[valid];
      if (embedded !== undefined) return embedded;
    }
    return NodeFS.readFileSync(NodePath.join(this.#bundledDir, `${valid}.md`), "utf8");
  }

  /** The prompt's current text, override or built-in; notices hand edits on disk. */
  text(name: string): string {
    const valid = this.#requireName(name);
    return this.#current(valid).text;
  }

  /** Every change to the prompt, newest first. */
  history(name: string): PromptChange[] {
    const valid = this.#requireName(name);
    this.#observe(valid);
    const rows = this.#store.db
      .prepare("SELECT * FROM prompt_changes WHERE name = ? ORDER BY id DESC")
      .all(valid) as unknown as PromptChangeRow[];
    return rows.map(toChange);
  }

  /**
   * Replace the prompt's whole text; `null` (or text equal to the built-in) puts the built-in
   * back. Returns the change, or `null` when nothing changed.
   */
  set(
    name: string,
    text: string | null,
    by: string,
    note: string,
    byAgentId?: string | null,
  ): PromptChange | null {
    return this.#apply(name, text, by, note, text === null ? "reset" : "set", byAgentId);
  }

  /**
   * Put the prompt back to what an earlier change left (`change.after`), or to the built-in when
   * that change itself was a reset.
   */
  restore(
    name: string,
    changeId: string,
    by: string,
    byAgentId?: string | null,
  ): PromptChange | null {
    const valid = this.#requireName(name);
    const entry = this.#change(valid, changeId);
    const when = entry.at.slice(0, 16).replace("T", " ");
    const note = `Restored the text of the change of ${when} UTC (${entry.id})`;
    return this.#apply(
      valid,
      entry.after_builtin ? null : entry.after,
      by,
      note,
      "restore",
      byAgentId,
    );
  }

  #requireName(name: string): PromptName {
    if (!isPromptName(name)) {
      throw new SocietyError(
        "not_found",
        `No prompt ${JSON.stringify(name)}. The prompts are: ${PROMPT_NAMES.join(", ")}`,
      );
    }
    return name;
  }

  #path(name: string): string {
    return NodePath.join(this.promptsDir, `${name}.md`);
  }

  #current(name: PromptName): { text: string; changed: boolean } {
    const own = this.#observe(name);
    return own === null
      ? { text: this.builtin(name), changed: false }
      : { text: own, changed: true };
  }

  #ownText(name: PromptName): string | null {
    if (this.promptsDir === "") return this.#memoryOverrides.get(name) ?? null;
    const path = this.#path(name);
    try {
      return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null;
    } catch {
      return null;
    }
  }

  #seen(name: PromptName): { text: string | null } | undefined {
    const row = this.#store.db.prepare("SELECT text FROM prompt_seen WHERE name = ?").get(name) as
      | { text: string | null }
      | undefined;
    if (!row) return undefined;
    return { text: row.text === null || row.text === undefined ? null : String(row.text) };
  }

  #setSeen(name: string, text: string | null): void {
    this.#store.db
      .prepare(
        `INSERT INTO prompt_seen (name, text) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET text = excluded.text`,
      )
      .run(name, text);
  }

  /** The override file's text, or null; records an edit made outside the society. */
  #observe(name: PromptName): string | null {
    const own = this.#ownText(name);
    const seen = this.#seen(name);
    if (!seen) {
      this.#setSeen(name, own);
      return own;
    }
    if (seen.text === own) return own;
    const builtin = this.builtin(name);
    this.#record(own, {
      name,
      action: "disk",
      by: "disk",
      note:
        own === null
          ? "The changed file was removed outside the society, so the built-in prompt is used again."
          : "The file was edited outside the society.",
      before: seen.text ?? builtin,
      after: own ?? builtin,
      before_builtin: seen.text === null,
      after_builtin: own === null,
    });
    return own;
  }

  #write(name: PromptName, text: string | null): void {
    if (this.promptsDir === "") {
      if (text === null) this.#memoryOverrides.delete(name);
      else this.#memoryOverrides.set(name, text);
      return;
    }
    const path = this.#path(name);
    if (text === null) {
      NodeFS.rmSync(path, { force: true });
      return;
    }
    NodeFS.mkdirSync(this.promptsDir, { recursive: true });
    // Whole or not at all: a half-written prompt would be what the next agent is told.
    const tmp = `${path}.tmp`;
    NodeFS.writeFileSync(tmp, text);
    NodeFS.renameSync(tmp, path);
  }

  #apply(
    name: string,
    text: string | null,
    by: string,
    note: string,
    action: "set" | "reset" | "restore",
    byAgentId?: string | null,
  ): PromptChange | null {
    const valid = this.#requireName(name);
    const before = this.#current(valid);
    const builtin = this.builtin(valid);
    const own = text === null || text === builtin ? null : text;
    if (
      (own === null && !before.changed) ||
      (own !== null && before.changed && own === before.text)
    ) {
      return null;
    }
    this.#write(valid, own);
    const effectiveAction: PromptChange["action"] =
      action === "restore" ? "restore" : own === null ? "reset" : "set";
    const change = this.#record(own, {
      name: valid,
      action: effectiveAction,
      by,
      note,
      before: before.text,
      after: own ?? builtin,
      before_builtin: !before.changed,
      after_builtin: own === null,
    });
    if (byAgentId !== undefined && byAgentId !== null) {
      this.#options.onAgentPromptWrite?.(byAgentId, change);
    }
    return change;
  }

  #last(name: PromptName): PromptChange | null {
    const row = this.#store.db
      .prepare("SELECT * FROM prompt_changes WHERE name = ? ORDER BY id DESC LIMIT 1")
      .get(name) as unknown as PromptChangeRow | undefined;
    return row ? toChange(row) : null;
  }

  #change(name: PromptName, changeId: string): PromptChange {
    const row = this.#store.db
      .prepare("SELECT * FROM prompt_changes WHERE name = ? AND id = ?")
      .get(name, changeId) as unknown as PromptChangeRow | undefined;
    if (!row) {
      throw new SocietyError("not_found", `No change ${changeId} in the history of ${name}`);
    }
    return toChange(row);
  }

  /** Notes `seen` as the file's text and keeps the change in one transaction, then emits. */
  #record(seen: string | null, fields: Omit<PromptChange, "id" | "at">): PromptChange {
    const change: PromptChange = {
      id: makeId("promptChange"),
      at: new Date().toISOString(),
      ...fields,
    };
    this.#store.transaction(() => {
      this.#setSeen(change.name, seen);
      this.#store.db
        .prepare(
          `INSERT INTO prompt_changes
             (id, name, action, "by", note, at, "before", "after", before_builtin, after_builtin)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          change.id,
          change.name,
          change.action,
          change.by,
          change.note,
          change.at,
          change.before,
          change.after,
          change.before_builtin ? 1 : 0,
          change.after_builtin ? 1 : 0,
        );
    });
    this.#events.emit("prompt.updated", summarize(change));
    return change;
  }
}
