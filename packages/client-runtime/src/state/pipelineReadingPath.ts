import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import type * as Api from "@t3tools/contracts/pipelineReadingPath";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

function request<A, E, R>(
  input: Omit<
    Parameters<typeof executeConnectedEnvironmentHttpRequest<"pipelineReadingPath", A, E, R>>[0],
    "group"
  >,
) {
  return executeConnectedEnvironmentHttpRequest({ group: "pipelineReadingPath", ...input });
}

export function createDiffClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    workspace: createEnvironmentQueryAtomFamily(runtime, {
      label: "diff:workspace",
      idleTtlMs: 5 * 60_000,
      execute: (payload: typeof Api.WorkspaceRequest.Type) =>
        request({
          method: "POST",
          timeoutMs: 30_000,
          url: (urls) => urls.workspace(),
          request: ({ client, headers }) => client.workspace({ payload, headers }),
        }),
    }),
    document: createEnvironmentQueryAtomFamily(runtime, {
      label: "diff:document",
      idleTtlMs: 5 * 60_000,
      execute: (payload: typeof Api.DocumentRequest.Type) =>
        request({
          method: "POST",
          timeoutMs: 30_000,
          url: (urls) => urls.document(),
          request: ({ client, headers }) => client.document({ payload, headers }),
        }),
    }),
    inspect: createEnvironmentQueryAtomFamily(runtime, {
      label: "diff:inspect",
      idleTtlMs: 5 * 60_000,
      execute: (payload: typeof Api.InspectRequest.Type) =>
        request({
          method: "POST",
          timeoutMs: 30_000,
          url: (urls) => urls.inspect(),
          request: ({ client, headers }) => client.inspect({ payload, headers }),
        }),
    }),
    search: createEnvironmentQueryAtomFamily(runtime, {
      label: "diff:search",
      idleTtlMs: 60_000,
      execute: (payload: typeof Api.SearchRequest.Type) =>
        request({
          method: "POST",
          timeoutMs: 30_000,
          url: (urls) => urls.search(),
          request: ({ client, headers }) => client.search({ payload, headers }),
        }),
    }),
  };
}

export type DiffMode = "source" | "review" | "unified" | "preview";
export interface DiffDestination {
  readonly projectId?: typeof Api.WorkspaceRequest.Type.projectId;
  readonly service?: string;
  readonly pullNumber?: number;
  readonly digest?: string;
  readonly path?: string;
  readonly folder?: string;
  readonly line?: number;
  readonly mode?: DiffMode;
  readonly maximize?: boolean;
}
export function resolveDiffDestination(
  data: Api.WorkspaceSnapshot,
  destination: DiffDestination | undefined,
) {
  if (!destination || destination.service || data.services.length < 2) return destination;
  const { path, folder } = destination;
  const target = folder === undefined ? path : folder + "/";
  if (
    !target ||
    (folder === undefined
      ? data.files.includes(target)
      : data.files.some((file) => file.startsWith(target)))
  )
    return destination;
  const service = data.services.find(({ name }) => target.startsWith(name + "/"));
  if (!service) return destination;
  const relative = target.slice(service.name.length + 1);
  return {
    ...destination,
    service: service.name,
    ...(folder === undefined ? { path: relative } : { folder: relative.slice(0, -1) }),
  };
}

interface Step {
  symbol: string;
  kind: string;
  service?: string;
  path: string;
  line: number;
  children?: readonly Step[];
}
interface Chain {
  kind: "pr" | "feature";
  slices: readonly { label?: string; title: string; steps: readonly Step[] }[];
}
export function parseReadingChain(code: string): Chain | null {
  if (code.length > 100_000) return null;
  const label = (value: unknown): value is string =>
    typeof value === "string" && !!value.trim() && value.length <= 500;
  const record = (item: unknown): item is Record<string, unknown> =>
    typeof item === "object" && item !== null;
  let count = 0;
  function step(value: unknown, depth: number): value is Step {
    return (
      ++count <= 300 &&
      depth <= 12 &&
      record(value) &&
      label(value.symbol) &&
      label(value.kind) &&
      (value.service === undefined || label(value.service)) &&
      label(value.path) &&
      !/(^|\/)\.{1,2}(\/|$)|^\/|\\|[\u0000-\u001f]/.test(value.path) &&
      typeof value.line === "number" &&
      Number.isSafeInteger(value.line) &&
      value.line > 0 &&
      (value.children === undefined ||
        (Array.isArray(value.children) && value.children.every((child) => step(child, depth + 1))))
    );
  }
  try {
    const data: unknown = JSON.parse(code);
    if (
      record(data) &&
      (data.kind === "pr" || data.kind === "feature") &&
      Array.isArray(data.slices) &&
      data.slices.length > 0 &&
      data.slices.every(
        (slice) =>
          record(slice) &&
          label(slice.title) &&
          (slice.label === undefined || slice.label === "" || label(slice.label)) &&
          Array.isArray(slice.steps) &&
          slice.steps.length > 0 &&
          slice.steps.every((item) => step(item, 0)),
      )
    )
      return data as unknown as Chain;
  } catch {
    return null;
  }
  return null;
}

export function fuzzyFiles(paths: readonly string[], query: string) {
  const needle = query.toLowerCase();
  if (!needle) return paths.slice(0, 100);
  const hits: { path: string; score: number }[] = [];
  for (const path of paths) {
    const text = path.toLowerCase();
    let index = 0,
      score = 0;
    for (const char of needle) {
      const at = text.indexOf(char, index);
      if (at < 0) {
        index = -1;
        break;
      }
      score += at === index ? 4 : 0;
      index = at + 1;
    }
    if (index < 0) continue;
    score +=
      (text.slice(text.lastIndexOf("/") + 1).startsWith(needle)
        ? 100
        : text.includes(needle)
          ? 50
          : 0) -
      text.length / 50;
    hits.push({ path, score });
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, 100)
    .map((hit) => hit.path);
}

export function fileTree(paths: readonly string[]) {
  type Node = { path: string; name: string; children: Map<string, Node> };
  const root = new Map<string, Node>();
  const folders = new Set<string>();
  for (const path of paths) {
    let parent = root,
      prefix = "";
    for (const name of path.split("/")) {
      prefix = prefix ? prefix + "/" + name : name;
      if (prefix !== path) folders.add(prefix);
      let node = parent.get(name);
      if (!node) {
        node = { path: prefix, name, children: new Map() };
        parent.set(name, node);
      }
      parent = node.children;
    }
  }
  return { root, folders };
}
export function ancestors(path: string) {
  const result: string[] = [];
  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1))
    result.push(path.slice(0, at));
  return result;
}
export function workbenchRows(doc: Api.WorkbenchDocument, mode: Exclude<DiffMode, "preview">) {
  const head = doc.head.split(/\r?\n/),
    base = doc.base.split(/\r?\n/);
  type Hunk = Api.WorkbenchDocument["hunks"][number];
  const rows: { text: string; line: number; old: boolean; hunk?: Hunk | undefined }[] = [];
  const changed = new Map<number, Hunk>();
  const deleted = new Map<number, Hunk[]>();
  for (const hunk of mode === "source" ? [] : doc.hunks) {
    for (let i = 0; i < Math.max(1, hunk.added); i++)
      changed.set(Math.min(hunk.first + i, head.length), hunk);
    if (hunk.removed) {
      const at = Math.min(hunk.first, head.length + 1);
      deleted.set(at, [...(deleted.get(at) ?? []), hunk]);
    }
  }
  for (let line = 1; line <= head.length + 1; line++) {
    if (mode === "unified")
      for (const hunk of deleted.get(line) ?? []) {
        for (let n = hunk.oldFirst; n < hunk.oldFirst + hunk.removed; n++)
          rows.push({ text: base[n - 1] ?? "", line: n, old: true, hunk });
      }
    if (line <= head.length)
      rows.push({ text: head[line - 1]!, line, old: false, hunk: changed.get(line) });
  }
  return rows;
}

export function foldRanges(lines: readonly string[]) {
  const ranges = new Map<number, number>();
  const stack: { line: number; indent: number }[] = [];
  for (const [i, text] of lines.entries()) {
    if (!text.trim()) continue;
    const indent = text.search(/\S/);
    while (stack.length && stack.at(-1)!.indent >= indent) {
      const start = stack.pop()!.line;
      if (i + 1 - start > 1) ranges.set(start, i + 1);
    }
    if (/[[{(:]\s*(?:\/\/.*)?$/.test(text)) stack.push({ line: i + 1, indent });
  }
  for (const { line } of stack) if (lines.length > line) ranges.set(line, lines.length);
  return ranges;
}

export type UsageScope = "all" | "changed" | "production" | "tests";
export const defaultUsageFilters = {
  imports: true,
  reads: true,
  writes: true,
  directories: false,
  comments: true,
  preview: false,
};

export function usageRows(
  references: readonly Api.CodeLocation[],
  changes: Api.WorkspaceSnapshot["changes"],
  scope: UsageScope,
  filters: typeof defaultUsageFilters,
) {
  const changed = new Set(changes.map((item) => item.path));
  const names = new Map<string, Set<string>>();
  for (const { path } of references) {
    const name = path.split("/").at(-1)!;
    const paths = names.get(name) ?? new Set<string>();
    paths.add(path);
    names.set(name, paths);
  }
  return references.flatMap((hit) => {
    if (scope === "changed" && !changed.has(hit.path)) return [];
    if (scope === "tests" || scope === "production") {
      const inTests = hit.inTests ?? isTestChangedFile(hit.path);
      if (inTests !== (scope === "tests")) return [];
    }
    const kind =
      hit.kind ?? (hit.imported ? "import" : /\.mdx?$/i.test(hit.path) ? "comment" : "read");
    const visible =
      kind === "import" || kind === "export"
        ? filters.imports
        : kind === "write"
          ? filters.writes
          : kind === "comment"
            ? filters.comments
            : filters.reads;
    if (!visible) return [];
    const parts = hit.path.split("/");
    const name = parts.at(-1)!;
    const paths = names.get(name)!;
    let depth = /^index\./i.test(name) || paths.size > 1 ? 3 : 1;
    while (depth < parts.length && paths.size > 1) {
      const suffix = parts.slice(-depth).join("/");
      if (
        ![...paths].some(
          (path) => path !== hit.path && (path === suffix || path.endsWith("/" + suffix)),
        )
      )
        break;
      depth++;
    }
    return [{ hit, kind, label: filters.directories ? hit.path : parts.slice(-depth).join("/") }];
  });
}

export interface WorkbenchTabState<T extends { readonly path: string }> {
  readonly tabs: readonly T[];
  readonly pinned: ReadonlySet<string>;
  readonly active: T | null;
}

function nextActiveTab<T extends { readonly path: string }>(
  before: readonly T[],
  remaining: readonly T[],
  activePath: string | null,
): T | null {
  if (remaining.length === 0) return null;
  if (activePath !== null) {
    const kept = remaining.find((tab) => tab.path === activePath);
    if (kept) return kept;
    const oldIndex = before.findIndex((tab) => tab.path === activePath);
    if (oldIndex >= 0) {
      const remainingPaths = new Set(remaining.map((tab) => tab.path));
      for (let i = oldIndex + 1; i < before.length; i++) {
        if (remainingPaths.has(before[i]!.path)) {
          return remaining.find((tab) => tab.path === before[i]!.path) ?? remaining.at(-1)!;
        }
      }
      for (let i = oldIndex - 1; i >= 0; i--) {
        if (remainingPaths.has(before[i]!.path)) {
          return remaining.find((tab) => tab.path === before[i]!.path) ?? remaining[0]!;
        }
      }
    }
  }
  return remaining.at(-1) ?? null;
}

function prunePinned<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
): ReadonlySet<string> {
  const open = new Set(tabs.map((tab) => tab.path));
  const next = new Set<string>();
  for (const path of pinned) {
    if (open.has(path)) next.add(path);
  }
  return next;
}

export function closeWorkbenchTab<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  activePath: string | null,
  targetPath: string,
): WorkbenchTabState<T> {
  const remaining = tabs.filter((tab) => tab.path !== targetPath);
  const nextPinned = new Set(pinned);
  nextPinned.delete(targetPath);
  return {
    tabs: remaining,
    pinned: nextPinned,
    active: nextActiveTab(tabs, remaining, activePath),
  };
}

export function closeOtherWorkbenchTabs<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  targetPath: string,
): WorkbenchTabState<T> {
  const remaining = tabs.filter((tab) => tab.path === targetPath || pinned.has(tab.path));
  const target = remaining.find((tab) => tab.path === targetPath) ?? remaining.at(-1) ?? null;
  return { tabs: remaining, pinned: prunePinned(remaining, pinned), active: target };
}

export function closeAllWorkbenchTabs<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  activePath: string | null,
): WorkbenchTabState<T> {
  const hasUnpinned = tabs.some((tab) => !pinned.has(tab.path));
  if (!hasUnpinned) {
    return { tabs: [], pinned: new Set(), active: null };
  }
  const remaining = tabs.filter((tab) => pinned.has(tab.path));
  return {
    tabs: remaining,
    pinned: prunePinned(remaining, pinned),
    active: nextActiveTab(tabs, remaining, activePath),
  };
}

export function closeUnmodifiedWorkbenchTabs<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  changedPaths: ReadonlySet<string>,
  activePath: string | null,
): WorkbenchTabState<T> {
  const remaining = tabs.filter((tab) => pinned.has(tab.path) || changedPaths.has(tab.path));
  return {
    tabs: remaining,
    pinned: prunePinned(remaining, pinned),
    active: nextActiveTab(tabs, remaining, activePath),
  };
}

export function closeWorkbenchTabsToSide<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  targetPath: string,
  side: "left" | "right",
  activePath: string | null,
): WorkbenchTabState<T> {
  const index = tabs.findIndex((tab) => tab.path === targetPath);
  if (index < 0)
    return { tabs, pinned, active: tabs.find((tab) => tab.path === activePath) ?? null };
  const remaining = tabs.filter(
    (tab, i) => pinned.has(tab.path) || (side === "left" ? i >= index : i <= index),
  );
  return {
    tabs: remaining,
    pinned: prunePinned(remaining, pinned),
    active: nextActiveTab(tabs, remaining, activePath),
  };
}

export function togglePinWorkbenchTab<T extends { readonly path: string }>(
  tabs: readonly T[],
  pinned: ReadonlySet<string>,
  targetPath: string,
): { readonly tabs: readonly T[]; readonly pinned: ReadonlySet<string> } {
  const nextPinned = new Set(pinned);
  if (nextPinned.has(targetPath)) nextPinned.delete(targetPath);
  else nextPinned.add(targetPath);
  const pinnedTabs = tabs.filter((tab) => nextPinned.has(tab.path));
  const unpinnedTabs = tabs.filter((tab) => !nextPinned.has(tab.path));
  return { tabs: [...pinnedTabs, ...unpinnedTabs], pinned: nextPinned };
}
