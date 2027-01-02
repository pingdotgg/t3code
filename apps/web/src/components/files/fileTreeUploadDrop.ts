import {
  isGitUploadPathSegment,
  type WorkspaceUploadCandidate,
} from "@t3tools/client-runtime/state/workspace-uploads";
import type { ProjectEntry } from "@t3tools/contracts";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { isElementOfAnyWindow, isNodeOfAnyWindow } from "~/lib/ownerWindow";

interface FileSystemEntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface FileSystemFileEntryLike extends FileSystemEntryLike {
  readonly isFile: true;
  file(successCallback: (file: File) => void, errorCallback?: (error: unknown) => void): void;
}

interface FileSystemDirectoryReaderLike {
  readEntries(
    successCallback: (entries: ReadonlyArray<FileSystemEntryLike>) => void,
    errorCallback?: (error: unknown) => void,
  ): void;
}

interface FileSystemDirectoryEntryLike extends FileSystemEntryLike {
  readonly isDirectory: true;
  createReader(): FileSystemDirectoryReaderLike;
}

export interface ExternalUploadDragTransfer {
  readonly types: ReadonlyArray<string>;
  readonly files: ArrayLike<File>;
  readonly items?: ArrayLike<{
    readonly kind: string;
    getAsFile(): File | null;
    webkitGetAsEntry?(): FileSystemEntryLike | null;
  }>;
  dropEffect?: string;
}

export function isExternalWorkspaceUploadDrag(
  dataTransfer: Pick<ExternalUploadDragTransfer, "types"> | null,
  isInternalDragInProgress: boolean,
): boolean {
  if (isInternalDragInProgress || dataTransfer === null) return false;
  const types = Array.from(dataTransfer.types);
  return types.includes("Files") && !types.includes(COMPOSER_MENTION_DRAG_TYPE);
}

function readItemPathAttribute(node: unknown): string | null {
  if (typeof node !== "object" || node === null) return null;
  const element = node as { getAttribute?: (name: string) => string | null };
  return typeof element.getAttribute === "function" ? element.getAttribute("data-item-path") : null;
}

function findShadowRowPathAtPoint(
  rootElement: Element | null | undefined,
  clientX: number | undefined,
  clientY: number | undefined,
): string | null {
  if (!rootElement || clientX === undefined || clientY === undefined) return null;
  const candidates = [rootElement, ...Array.from(rootElement.querySelectorAll("*"))];
  for (const element of candidates) {
    const shadow = element.shadowRoot;
    if (!shadow || typeof shadow.elementFromPoint !== "function") continue;
    const hit = shadow.elementFromPoint(clientX, clientY);
    const row = hit?.closest?.("[data-item-path]");
    const itemPath = row?.getAttribute("data-item-path");
    if (itemPath) return itemPath;
  }
  return null;
}

export function parentDirectoryOfFilePath(relativePath: string | null | undefined): string {
  if (!relativePath) return "";
  const cleanPath = relativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (cleanPath.length === 0 || cleanPath === ".") return "";
  const lastSlash = cleanPath.lastIndexOf("/");
  return lastSlash === -1 ? "" : cleanPath.slice(0, lastSlash);
}

export function resolveDropTargetDirectory(input: {
  readonly composedPath: ReadonlyArray<unknown>;
  readonly entryKinds: ReadonlyMap<string, ProjectEntry["kind"]>;
  readonly rootElement?: Element | null;
  readonly clientX?: number;
  readonly clientY?: number;
}): string {
  let rawItemPath: string | null = null;
  for (const node of input.composedPath) {
    rawItemPath = readItemPathAttribute(node);
    if (rawItemPath !== null) break;
  }
  if (rawItemPath === null) {
    rawItemPath = findShadowRowPathAtPoint(input.rootElement, input.clientX, input.clientY);
  }
  if (rawItemPath === null) return "";
  const cleanPath = rawItemPath.replace(/\/+$/, "");
  if (cleanPath.length === 0) return "";
  if (rawItemPath.endsWith("/") || input.entryKinds.get(cleanPath) === "directory") {
    return cleanPath;
  }
  return parentDirectoryOfFilePath(cleanPath);
}

const TREE_DROP_TARGET_ATTRIBUTE = "data-upload-drop-target";

export function syncTreeDropTargetHighlight(
  rootElement: Element | null | undefined,
  targetDirectory: string | null,
): void {
  if (!rootElement) return;
  const expectedItemPath = targetDirectory ? `${targetDirectory}/` : null;
  const candidates = [rootElement, ...Array.from(rootElement.querySelectorAll("*"))];
  for (const element of candidates) {
    const shadow = element.shadowRoot;
    if (!shadow) continue;
    for (const active of shadow.querySelectorAll(`[${TREE_DROP_TARGET_ATTRIBUTE}]`)) {
      if (expectedItemPath === null || active.getAttribute("data-item-path") !== expectedItemPath) {
        active.removeAttribute(TREE_DROP_TARGET_ATTRIBUTE);
      }
    }
    if (expectedItemPath === null) continue;
    for (const row of shadow.querySelectorAll("[data-item-path]")) {
      if (row.getAttribute("data-item-path") === expectedItemPath) {
        row.setAttribute(TREE_DROP_TARGET_ATTRIBUTE, "true");
        break;
      }
    }
  }
}

function readFileFromEntry(entry: FileSystemFileEntryLike): Promise<File> {
  return new Promise<File>((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

async function readAllDirectoryEntries(
  directory: FileSystemDirectoryEntryLike,
): Promise<ReadonlyArray<FileSystemEntryLike>> {
  const reader = directory.createReader();
  const collected: Array<FileSystemEntryLike> = [];
  for (;;) {
    const batch = await new Promise<ReadonlyArray<FileSystemEntryLike>>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    collected.push(...batch);
  }
  return collected;
}

async function collectEntryCandidates(
  entry: FileSystemEntryLike,
  parentPrefix: string,
  candidates: Array<WorkspaceUploadCandidate<File>>,
  unreadablePaths: Array<string>,
): Promise<number> {
  if (isGitUploadPathSegment(entry.name)) {
    return 1;
  }
  const entryPath = parentPrefix.length > 0 ? `${parentPrefix}/${entry.name}` : entry.name;
  if (entry.isFile) {
    try {
      const file = await readFileFromEntry(entry as FileSystemFileEntryLike);
      candidates.push({
        relativePath: entryPath,
        sizeBytes: file.size,
        mimeType: file.type,
        source: file,
      });
    } catch {
      unreadablePaths.push(entryPath);
    }
    return 0;
  }
  if (entry.isDirectory) {
    let children: ReadonlyArray<FileSystemEntryLike>;
    try {
      children = await readAllDirectoryEntries(entry as FileSystemDirectoryEntryLike);
    } catch {
      unreadablePaths.push(entryPath);
      return 0;
    }
    let skippedGitCount = 0;
    for (const child of children) {
      skippedGitCount += await collectEntryCandidates(
        child,
        entryPath,
        candidates,
        unreadablePaths,
      );
    }
    return skippedGitCount;
  }
  return 0;
}

export function candidatesFromFileList(
  files: ArrayLike<File>,
): ReadonlyArray<WorkspaceUploadCandidate<File>> {
  return Array.from(files).map((file) => ({
    relativePath:
      typeof file.webkitRelativePath === "string" && file.webkitRelativePath.length > 0
        ? file.webkitRelativePath
        : file.name,
    sizeBytes: file.size,
    mimeType: file.type,
    source: file,
  }));
}

export interface ExtractedDroppedWorkspaceFiles {
  readonly candidates: ReadonlyArray<WorkspaceUploadCandidate<File>>;
  readonly skippedGitCount: number;
  readonly unreadablePaths: ReadonlyArray<string>;
}

export interface ExternalUploadDropOptions {
  readonly confirmDestination?: boolean;
}

export function makeExternalUploadDropHandlers(host: {
  readonly canUpload: boolean;
  readonly isInternalDragInProgress: () => boolean;
  readonly entryKinds: ReadonlyMap<string, ProjectEntry["kind"]>;
  readonly dropTargetDirectory: string | null;
  readonly setDropTargetDirectory: (directory: string | null) => void;
  readonly beginDrop: (
    targetDirectory: string,
    options?: ExternalUploadDropOptions,
  ) => (extracted: ExtractedDroppedWorkspaceFiles) => void;
}) {
  const resolveTarget = (event: {
    readonly currentTarget: EventTarget | null;
    readonly nativeEvent: { composedPath(): ReadonlyArray<unknown> };
    readonly clientX: number;
    readonly clientY: number;
  }) =>
    resolveDropTargetDirectory({
      composedPath: event.nativeEvent.composedPath(),
      entryKinds: host.entryKinds,
      rootElement: isElementOfAnyWindow(event.currentTarget) ? event.currentTarget : null,
      clientX: event.clientX,
      clientY: event.clientY,
    });

  return {
    onDragEnter(event: {
      readonly currentTarget: EventTarget | null;
      readonly dataTransfer: ExternalUploadDragTransfer | null;
      readonly nativeEvent: { composedPath(): ReadonlyArray<unknown> };
      readonly clientX: number;
      readonly clientY: number;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (
        !host.canUpload ||
        !isExternalWorkspaceUploadDrag(event.dataTransfer, host.isInternalDragInProgress())
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation?.();
      host.setDropTargetDirectory(resolveTarget(event));
    },
    onDragOver(event: {
      readonly currentTarget: EventTarget | null;
      readonly dataTransfer: ExternalUploadDragTransfer;
      readonly nativeEvent: { composedPath(): ReadonlyArray<unknown> };
      readonly clientX: number;
      readonly clientY: number;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (
        !host.canUpload ||
        !isExternalWorkspaceUploadDrag(event.dataTransfer, host.isInternalDragInProgress())
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation?.();
      event.dataTransfer.dropEffect = "copy";
      const nextDirectory = resolveTarget(event);
      if (host.dropTargetDirectory !== nextDirectory) {
        host.setDropTargetDirectory(nextDirectory);
      }
    },
    onDragLeave(event: {
      readonly relatedTarget: EventTarget | null;
      readonly currentTarget: { contains(target: Node | null): boolean };
    }) {
      if (host.dropTargetDirectory === null) return;
      if (
        isNodeOfAnyWindow(event.relatedTarget) &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      host.setDropTargetDirectory(null);
    },
    onDrop(event: {
      readonly currentTarget: EventTarget | null;
      readonly dataTransfer: ExternalUploadDragTransfer;
      readonly nativeEvent: { composedPath(): ReadonlyArray<unknown> };
      readonly clientX: number;
      readonly clientY: number;
      readonly altKey?: boolean;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (
        !host.canUpload ||
        !isExternalWorkspaceUploadDrag(event.dataTransfer, host.isInternalDragInProgress())
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation?.();
      const targetDirectory = resolveTarget(event);
      const commitDrop = host.beginDrop(targetDirectory, {
        confirmDestination: event.altKey === true,
      });
      host.setDropTargetDirectory(null);
      void extractDroppedWorkspaceFiles(event.dataTransfer)
        .then(commitDrop)
        .catch(() => {
          commitDrop({
            candidates: [],
            skippedGitCount: 0,
            unreadablePaths: [targetDirectory || "."],
          });
        });
    },
  };
}

export function makeFixedTargetUploadDropHandlers(host: {
  readonly canUpload: boolean;
  readonly targetDirectory: string;
  readonly active: boolean;
  readonly setActive: (active: boolean) => void;
  readonly confirmDestination?: boolean;
  readonly onDropExtracted: (
    targetDirectory: string,
    extracted: ExtractedDroppedWorkspaceFiles,
    options?: ExternalUploadDropOptions,
  ) => void;
}) {
  return {
    onDragEnter(event: {
      readonly dataTransfer: ExternalUploadDragTransfer | null;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (!host.canUpload || !isExternalWorkspaceUploadDrag(event.dataTransfer, false)) return;
      event.preventDefault();
      event.stopPropagation?.();
      if (!host.active) host.setActive(true);
    },
    onDragOver(event: {
      readonly dataTransfer: ExternalUploadDragTransfer;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (!host.canUpload || !isExternalWorkspaceUploadDrag(event.dataTransfer, false)) return;
      event.preventDefault();
      event.stopPropagation?.();
      event.dataTransfer.dropEffect = "copy";
      if (!host.active) host.setActive(true);
    },
    onDragLeave(event: {
      readonly relatedTarget: EventTarget | null;
      readonly currentTarget: { contains(target: Node | null): boolean };
    }) {
      if (!host.active) return;
      if (
        isNodeOfAnyWindow(event.relatedTarget) &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      host.setActive(false);
    },
    onDrop(event: {
      readonly dataTransfer: ExternalUploadDragTransfer;
      readonly altKey?: boolean;
      preventDefault(): void;
      stopPropagation?(): void;
    }) {
      if (!host.canUpload || !isExternalWorkspaceUploadDrag(event.dataTransfer, false)) return;
      event.preventDefault();
      event.stopPropagation?.();
      host.setActive(false);
      const targetDirectory = host.targetDirectory;
      const confirmDestination = host.confirmDestination === true || event.altKey === true;
      void extractDroppedWorkspaceFiles(event.dataTransfer)
        .then((extracted) =>
          host.onDropExtracted(targetDirectory, extracted, { confirmDestination }),
        )
        .catch(() => {
          host.onDropExtracted(
            targetDirectory,
            {
              candidates: [],
              skippedGitCount: 0,
              unreadablePaths: [targetDirectory || "."],
            },
            { confirmDestination },
          );
        });
    },
  };
}

export async function extractDroppedWorkspaceFiles(
  dataTransfer: ExternalUploadDragTransfer,
): Promise<ExtractedDroppedWorkspaceFiles> {
  // Snapshot DataTransfer items synchronously before the first await clears the browser drag store.
  const fallbackFiles = Array.from(dataTransfer.files);
  const itemSnapshots: Array<
    | { readonly kind: "entry"; readonly entry: FileSystemEntryLike }
    | { readonly kind: "file"; readonly file: File }
  > = [];

  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      const entry = item.webkitGetAsEntry?.() ?? null;
      if (entry !== null) {
        itemSnapshots.push({ kind: "entry", entry });
        continue;
      }
      const file = item.getAsFile();
      if (file !== null) {
        itemSnapshots.push({ kind: "file", file });
      }
    }
  }

  if (itemSnapshots.length === 0) {
    return {
      candidates: candidatesFromFileList(fallbackFiles),
      skippedGitCount: 0,
      unreadablePaths: [],
    };
  }

  const candidates: Array<WorkspaceUploadCandidate<File>> = [];
  const unreadablePaths: Array<string> = [];
  let skippedGitCount = 0;
  for (const snapshot of itemSnapshots) {
    if (snapshot.kind === "file") {
      candidates.push({
        relativePath:
          typeof snapshot.file.webkitRelativePath === "string" &&
          snapshot.file.webkitRelativePath.length > 0
            ? snapshot.file.webkitRelativePath
            : snapshot.file.name,
        sizeBytes: snapshot.file.size,
        mimeType: snapshot.file.type,
        source: snapshot.file,
      });
    } else {
      skippedGitCount += await collectEntryCandidates(
        snapshot.entry,
        "",
        candidates,
        unreadablePaths,
      );
    }
  }

  return { candidates, skippedGitCount, unreadablePaths };
}
