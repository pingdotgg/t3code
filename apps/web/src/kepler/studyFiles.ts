import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { ProjectWriteFileError } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "../state/projects";

export type StudyFolder = Pick<EnvironmentProject, "environmentId" | "workspaceRoot">;
export const studyFolderName = "Kepler";
const dataFolder = studyFolderName + "/data/";
// The host returns at most 1 MiB per read, so a larger file could be saved but never opened again.
const maxFileBytes = 1024 * 1024;
const saveDelayMs = 600;

const isWriteError = Schema.is(ProjectWriteFileError);
type WriteOutcome = "saved" | "changed" | "unknown" | "failed";

/** `revision` is what a later write may replace; null when there is no file yet. */
export async function readStudyFile(
  study: StudyFolder,
  relativePath: string,
  encoding?: "base64",
): Promise<{ contents: string; revision: string | null; truncated: boolean } | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId: study.environmentId,
      input: {
        cwd: study.workspaceRoot,
        relativePath,
        allowMissing: true,
        ...(encoding ? { encoding } : {}),
      },
    }),
    { label: "Read study file", reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return null;
  const { contents, exists, truncated } = result.value;
  return { contents, truncated, revision: exists === false ? null : fileContentRevision(contents) };
}

export async function writeStudyFile(
  study: StudyFolder,
  relativePath: string,
  contents: string,
  replaces: readonly string[] | null,
  encoding?: "base64",
): Promise<WriteOutcome> {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.writeFile,
    {
      environmentId: study.environmentId,
      input: {
        cwd: study.workspaceRoot,
        relativePath,
        contents,
        ...(encoding ? { encoding } : {}),
        ...(replaces ? { ifRevisions: replaces } : {}),
      },
    },
    { label: "Save study file", reportFailure: false },
  );
  if (result._tag === "Success") return "saved";
  if (isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result)) return "unknown";
  const error = squashAtomCommandFailure(result);
  return isWriteError(error) && error.failure === "changed_on_disk" ? "changed" : "failed";
}

export type StudyFileKind<T> = {
  /** File name inside the study's Kepler/data folder. */
  readonly name: string;
  readonly empty: T;
  readonly parse: (data: unknown) => T | null;
  /** What an earlier version kept in this browser, used once when the study has no file yet. */
  readonly legacy?: (study: EnvironmentProject) => T | null;
};
export type StudyProblem = "read" | "write" | "changed" | "large";
export type StudyState<T> = {
  readonly status: "loading" | "ready";
  readonly value: T;
  readonly saving: boolean;
  readonly problem: StudyProblem | null;
};

type Unsaved = { base: string[] | null; contents: string };

export class StudyFile<T> {
  readonly path: string;
  private state: StudyState<T>;
  private readonly listeners = new Set<() => void>();
  // Every text the file may hold because of us. Anything else came from somewhere else.
  private replaces: string[] | null = null;
  private dirty = false;
  // Counts edits, so a read that began before one never puts older text back.
  private edits = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reads = 0;
  private writing: Promise<boolean> | undefined;
  private readonly unsavedKey: string;

  constructor(
    private readonly study: EnvironmentProject,
    private readonly kind: StudyFileKind<T>,
  ) {
    this.path = dataFolder + kind.name;
    this.unsavedKey =
      "kepler:unsaved:" + JSON.stringify([study.environmentId, study.workspaceRoot, this.path]);
    this.state = { status: "loading", value: kind.empty, saving: false, problem: null };
  }

  readonly getSnapshot = () => this.state;
  readonly subscribe = (listener: () => void) => {
    // Another device or a text editor may have changed the file since this was last on screen.
    if (!this.listeners.size && !this.dirty) void this.load();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) void this.flush();
    };
  };

  private set(patch: Partial<StudyState<T>>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  // The newest read wins, so one that never answers cannot block the file for good.
  readonly load = async () => {
    const read = ++this.reads;
    await this.writing;
    const { edits } = this;
    const file = await readStudyFile(this.study, this.path);
    if (this.dirty || edits !== this.edits || read !== this.reads) return;
    const kept = this.keptUnsaved();
    if (!file || file.truncated) {
      // A refresh that fails, such as while offline, leaves what is on screen.
      if (this.state.status === "loading") this.set({ problem: "read" });
      return;
    }
    if (file.revision === null) {
      const value = this.decode(kept?.contents) ?? this.kind.legacy?.(this.study) ?? null;
      this.replaces = null;
      this.set({ status: "ready", value: value ?? this.kind.empty, problem: null });
      if (value !== null) void this.save(value, true);
      return;
    }
    const value = this.decode(file.contents);
    // Never write over a file that cannot be understood.
    if (value === null) return this.set({ problem: "read" });
    this.replaces = [file.revision];
    const unsaved = this.decode(kept?.contents);
    if (kept && unsaved !== null && kept.contents !== file.contents) {
      this.dirty = true;
      const safe = kept.base?.includes(file.revision);
      this.set({ status: "ready", value: unsaved, problem: safe ? null : "changed" });
      if (safe) void this.flush();
      return;
    }
    this.forgetUnsaved();
    this.set({ status: "ready", value, problem: null });
  };

  private decode(contents: string | undefined): T | null {
    if (contents === undefined) return null;
    try {
      return this.kind.parse(JSON.parse(contents));
    } catch {
      return null;
    }
  }
  private encode() {
    return JSON.stringify(this.state.value, null, 2) + "\n";
  }

  /** Shows the change at once. Resolves true when it is on disk, for steps that depend on it. */
  readonly save = (value: T, now = false): Promise<boolean> => {
    this.dirty = true;
    this.edits++;
    this.set({ status: "ready", value });
    clearTimeout(this.timer);
    if (now) return this.flush();
    this.timer = setTimeout(() => void this.flush(), saveDelayMs);
    return Promise.resolve(true);
  };

  readonly flush = (): Promise<boolean> => {
    clearTimeout(this.timer);
    if (!this.dirty) return this.writing ?? Promise.resolve(true);
    if (this.state.problem === "changed") return Promise.resolve(false);
    return (this.writing ??= this.write().finally(() => (this.writing = undefined)));
  };

  private async write(): Promise<boolean> {
    this.set({ saving: true });
    while (this.dirty) {
      const contents = this.encode();
      if (new TextEncoder().encode(contents).length > maxFileBytes) {
        this.keepUnsaved();
        this.set({ saving: false, problem: "large" });
        return false;
      }
      this.dirty = false;
      const outcome = await writeStudyFile(this.study, this.path, contents, this.replaces);
      if (outcome === "saved") {
        this.replaces = [fileContentRevision(contents)];
        this.forgetUnsaved();
        continue;
      }
      this.dirty = true;
      if (outcome === "unknown" && this.replaces) this.replaces.push(fileContentRevision(contents));
      this.keepUnsaved();
      this.set({ saving: false, problem: outcome === "changed" ? "changed" : "write" });
      return false;
    }
    this.set({ saving: false, problem: null });
    return true;
  }

  /** Answers a "changed" problem: keep what is on screen, or take what is in the folder. */
  readonly resolve = async (keep: "mine" | "file") => {
    if (keep === "mine") {
      const file = await readStudyFile(this.study, this.path);
      if (!file) return this.set({ problem: "changed" });
      this.replaces = file.revision === null ? null : [file.revision];
      this.dirty = true;
      this.set({ problem: null });
      await this.flush();
      return;
    }
    clearTimeout(this.timer);
    this.dirty = false;
    this.forgetUnsaved();
    await this.load();
  };

  private keptUnsaved(): Unsaved | null {
    try {
      const kept: unknown = JSON.parse(localStorage.getItem(this.unsavedKey) ?? "null");
      return kept && typeof kept === "object" && "contents" in kept ? (kept as Unsaved) : null;
    } catch {
      return null;
    }
  }
  readonly keepUnsaved = () => {
    if (!this.dirty) return;
    try {
      const unsaved: Unsaved = { base: this.replaces, contents: this.encode() };
      localStorage.setItem(this.unsavedKey, JSON.stringify(unsaved));
    } catch {
      // The browser is full; the change is still on screen and the problem is shown there.
    }
  };
  private forgetUnsaved() {
    try {
      localStorage.removeItem(this.unsavedKey);
    } catch {
      // Without browser storage nothing was kept.
    }
  }
}

const open = new Map<string, StudyFile<never>>();
if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => {
    for (const file of open.values()) {
      file.keepUnsaved();
      void file.flush();
    }
  });

/** One instance per file, so a screen that closes and reopens never races its own save. */
export function studyFile<T>(study: EnvironmentProject, kind: StudyFileKind<T>): StudyFile<T> {
  const key = JSON.stringify([study.environmentId, study.workspaceRoot, kind.name]);
  const existing = open.get(key);
  if (existing) return existing as unknown as StudyFile<T>;
  const file = new StudyFile(study, kind);
  open.set(key, file as unknown as StudyFile<never>);
  return file;
}

export function useStudyFile<T>(study: EnvironmentProject, kind: StudyFileKind<T>) {
  const file = studyFile(study, kind);
  return { file, ...useSyncExternalStore(file.subscribe, file.getSnapshot) };
}
