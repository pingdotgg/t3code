import type { StudioDocument } from "./studioStore";

/** The last segment of a path written with either separator. */
export function studioBasename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/** The folder of a workspace-relative path, "" at the workspace root. */
export function studioDirname(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"), 0));
}

/** A reason to set inside a sentence of ours: trimmed, without its own closing period. */
export function studioReason(text: string): string {
  return text.trim().replace(/\.+$/u, "");
}

export interface StudioSaveRequest {
  readonly name: string;
  readonly saveAs: boolean;
  readonly export: boolean;
}

export interface StudioSaveTarget {
  readonly cwd: string;
  readonly relativePath: string;
  /** The session's document is this file once the write lands. */
  readonly becomesDocument: boolean;
}

/**
 * Where an app's save lands. Save writes the open document; Save As and Export write the app's
 * file name into the document's folder, or the workspace root when nothing came from the
 * workspace. `null` when there is no workspace to write into.
 */
export function resolveStudioSaveTarget(input: {
  readonly document: StudioDocument | null;
  readonly workspaceRoot: string | null;
  readonly file: StudioSaveRequest;
}): StudioSaveTarget | null {
  const { document, file } = input;
  const name = studioBasename(file.name);
  if (document !== null) {
    // A Save under another name (an app saving an opened SVG in its own format) is a new file;
    // only a Save under the document's own name may replace it.
    if (!file.saveAs && !file.export && name === studioBasename(document.relativePath))
      return { cwd: document.cwd, relativePath: document.relativePath, becomesDocument: false };
    if (name === "") return null;
    const folder = studioDirname(document.relativePath);
    return {
      cwd: document.cwd,
      relativePath: folder === "" ? name : `${folder}/${name}`,
      becomesDocument: !file.export,
    };
  }
  if (input.workspaceRoot === null || name === "") return null;
  return { cwd: input.workspaceRoot, relativePath: name, becomesDocument: !file.export };
}

/**
 * Whether the user confirms a save before it is written: every Save As, Export, and Save that
 * would create a file. Only a Save of the open document under its own name writes unasked.
 */
export function studioSaveNeedsConfirmation(input: {
  readonly document: StudioDocument | null;
  readonly file: StudioSaveRequest;
}): boolean {
  const { document, file } = input;
  if (file.saveAs || file.export || document === null) return true;
  return studioBasename(file.name) !== studioBasename(document.relativePath);
}

/**
 * Whether an app's save is an agent's export, written unasked under a free name and never
 * adopted as the document: it arrives while an agent's call to the tab runs, and is not the open
 * document itself. Some apps (FilmCraft) mark no export, so a file under another name counts.
 * A Save As, and any save with no open document, still asks.
 */
export function studioAgentExport(input: {
  readonly document: StudioDocument | null;
  readonly file: StudioSaveRequest;
  readonly agentCall: boolean;
}): boolean {
  const { document, file } = input;
  if (!input.agentCall || file.saveAs || document === null) return false;
  return file.export || studioBasename(file.name) !== studioBasename(document.relativePath);
}

/** Where a file handed to another app lands: beside the document it came from, if any. */
export function studioHandoffDocument(input: {
  readonly source: StudioDocument | null;
  readonly name: string;
}): StudioDocument | null {
  const { source } = input;
  const name = studioBasename(input.name);
  if (source === null || name === "") return null;
  const folder = studioDirname(source.relativePath);
  return {
    environmentId: source.environmentId,
    cwd: source.cwd,
    relativePath: folder === "" ? name : `${folder}/${name}`,
  };
}

/** How one write through a scope's save flow ended. */
export type StudioWrite =
  /** relativePath: the name a write that keeps existing files took. */
  | { readonly status: "saved"; readonly relativePath?: string }
  | { readonly status: "declined" }
  | {
      readonly status: "failed";
      /** late: the agent's call timed out before the user confirmed, so nothing was written. */
      readonly cause: "late" | "offline" | "bad-url" | "server";
      readonly detail?: string;
    };

export type StudioPostResult =
  /** relativePath: the name a save that keeps existing files took. */
  | { readonly ok: true; readonly relativePath?: string }
  | { readonly ok: false; readonly status: number; readonly detail: string };

/** Sends a save's bytes to the URL `studio.createSaveUrl` issued. */
export async function postStudioSave(input: {
  readonly url: string;
  readonly bytes: ArrayBuffer;
  readonly fetch: typeof fetch;
}): Promise<StudioPostResult> {
  // Called unbound: a browser's fetch throws "Illegal invocation" when `this` is not the window.
  const send = input.fetch;
  const response = await send(input.url, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: input.bytes,
  });
  if (response.ok) {
    if (response.status !== 200) return { ok: true };
    const body: unknown = await response.json().catch(() => null);
    const written = typeof body === "object" && body !== null ? body : {};
    return "relativePath" in written && typeof written.relativePath === "string"
      ? { ok: true, relativePath: written.relativePath }
      : { ok: true };
  }
  const detail = (await response.text().catch(() => "")).trim();
  return { ok: false, status: response.status, detail };
}
