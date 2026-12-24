import type { SandboxEntry, SandboxProfileInfo } from "@t3tools/contracts/sandbox";

import type {
  SandboxMarkInfo,
  SandboxPluginCatalog,
  SandboxPluginUiMetadata,
  SandboxPluginUiTag,
} from "./sandboxMarks.ts";

export interface ResolvedSandboxPluginTag {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly tone: NonNullable<SandboxPluginUiTag["tone"]>;
}

export interface ResolvedSandboxPluginLink {
  readonly label: string;
  readonly tag: string;
  readonly value: string;
  readonly url: string;
}

export interface ResolvedSandboxPluginAction {
  readonly pluginId: string;
  readonly command: string;
  readonly label: string;
  readonly confirm: boolean;
  readonly scope: "sandbox" | "tree";
  readonly tone: "default" | "danger";
}

export interface ResolvedSandboxPluginDecorations {
  readonly mark: SandboxMarkInfo | undefined;
  readonly pluginDisplayName: string | null;
  readonly tags: readonly ResolvedSandboxPluginTag[];
  readonly links: readonly ResolvedSandboxPluginLink[];
  readonly actions: readonly ResolvedSandboxPluginAction[];
}

export interface SandboxTreeNode {
  readonly sandbox: SandboxEntry;
  readonly depth: number;
  readonly parentName: string | null;
  readonly descendantCount: number;
}

export function resolvePluginHttpsUrl(template: string, rawValue: string): string | null {
  const trimmedTemplate = template.trim();
  const trimmedValue = rawValue.trim();
  if (!trimmedTemplate || !trimmedValue) return null;
  if (/[\r\n\0\\]/.test(trimmedTemplate) || /[\r\n\0\\]/.test(trimmedValue)) return null;

  let templateOrigin: string;
  try {
    const placeholderUrl = new URL(trimmedTemplate.replace(/\{value\}/g, "placeholder"));
    if (
      placeholderUrl.protocol !== "https:" ||
      placeholderUrl.username ||
      placeholderUrl.password
    ) {
      return null;
    }
    templateOrigin = placeholderUrl.origin;
  } catch {
    return null;
  }

  const segments = trimmedValue.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  const encodedValue = segments.map((segment) => encodeURIComponent(segment)).join("/");
  const candidate = trimmedTemplate.replace(/\{value\}/g, encodedValue);

  try {
    const resolved = new URL(candidate);
    if (
      resolved.protocol !== "https:" ||
      resolved.username ||
      resolved.password ||
      resolved.origin !== templateOrigin
    ) {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function activePluginIdsForSandbox(
  sandbox: SandboxEntry,
  profiles: readonly SandboxProfileInfo[],
  catalog: SandboxPluginCatalog,
): readonly string[] {
  const active: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      active.push(id);
    }
  };

  const profile = profiles.find((entry) => entry.name === sandbox.profile);
  if (profile) {
    for (const id of profile.plugins) {
      addId(id);
    }
  }

  const sandboxTags = sandbox.tags;
  if (sandboxTags) {
    for (const [pluginId, metadata] of catalog.plugins) {
      if (seen.has(pluginId)) continue;
      const parentTagValue =
        metadata.parentTag !== undefined ? sandboxTags[metadata.parentTag] : undefined;
      const matchesTag =
        (typeof parentTagValue === "string" && parentTagValue.trim().length > 0) ||
        (metadata.tags?.some((tag) => {
          const val = sandboxTags[tag.key];
          return typeof val === "string" && val.trim().length > 0;
        }) ??
          false) ||
        (metadata.links?.some((link) => {
          const val = sandboxTags[link.tag];
          return typeof val === "string" && val.trim().length > 0;
        }) ??
          false);
      if (matchesTag) {
        addId(pluginId);
      }
    }
  }

  return active;
}

function resolvePluginMark(
  pluginId: string,
  metadata: SandboxPluginUiMetadata,
  marks: ReadonlyMap<string, SandboxMarkInfo>,
): SandboxMarkInfo | undefined {
  return marks.get(pluginId) ?? (metadata.markIcon ? marks.get(metadata.markIcon) : undefined);
}

export function resolveSandboxPluginDecorations(
  sandbox: SandboxEntry,
  profiles: readonly SandboxProfileInfo[],
  catalog: SandboxPluginCatalog,
): ResolvedSandboxPluginDecorations {
  const activeIds = activePluginIdsForSandbox(sandbox, profiles, catalog);
  const sandboxTags = sandbox.tags ?? {};

  let mark: SandboxMarkInfo | undefined;
  let pluginDisplayName: string | null = null;
  const tags: ResolvedSandboxPluginTag[] = [];
  const seenTagKeys = new Set<string>();
  const links: ResolvedSandboxPluginLink[] = [];
  const seenLinks = new Set<string>();
  const actions: ResolvedSandboxPluginAction[] = [];
  const seenCommands = new Set<string>();

  for (const pluginId of activeIds) {
    const metadata = catalog.plugins.get(pluginId);
    if (!metadata) continue;

    if (!pluginDisplayName) {
      pluginDisplayName = metadata.displayName;
    }
    if (!mark) {
      mark = resolvePluginMark(pluginId, metadata, catalog.marks);
    }

    for (const tag of metadata.tags ?? []) {
      const value = sandboxTags[tag.key]?.trim();
      if (!value || seenTagKeys.has(tag.key)) continue;
      seenTagKeys.add(tag.key);
      tags.push({
        key: tag.key,
        label: tag.label,
        value,
        tone: tag.tone ?? "neutral",
      });
    }

    for (const link of metadata.links ?? []) {
      const value = sandboxTags[link.tag]?.trim();
      if (!value) continue;
      const url = resolvePluginHttpsUrl(link.urlTemplate, value);
      if (!url) continue;
      const dedupeKey = `${link.label}\0${url}`;
      if (seenLinks.has(dedupeKey)) continue;
      seenLinks.add(dedupeKey);
      links.push({
        label: link.label,
        tag: link.tag,
        value,
        url,
      });
    }

    for (const action of metadata.actions ?? []) {
      if (seenCommands.has(action.command)) continue;
      seenCommands.add(action.command);
      actions.push({
        pluginId,
        command: action.command,
        label: action.label,
        confirm: action.confirm === true,
        scope: action.scope ?? "sandbox",
        tone: action.tone ?? "default",
      });
    }
  }

  return {
    mark,
    pluginDisplayName,
    tags,
    links,
    actions,
  };
}

function parentNameForSandbox(
  sandbox: SandboxEntry,
  profiles: readonly SandboxProfileInfo[],
  catalog: SandboxPluginCatalog,
  knownNames: ReadonlySet<string>,
): string | null {
  const sandboxTags = sandbox.tags;
  if (!sandboxTags) return null;

  const candidateKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const pluginId of activePluginIdsForSandbox(sandbox, profiles, catalog)) {
    const parentTag = catalog.plugins.get(pluginId)?.parentTag;
    if (parentTag && !seenKeys.has(parentTag)) {
      seenKeys.add(parentTag);
      candidateKeys.push(parentTag);
    }
  }
  if (!seenKeys.has("sbx.parent")) {
    candidateKeys.push("sbx.parent");
  }

  for (const key of candidateKeys) {
    const parent = sandboxTags[key]?.trim();
    if (parent && parent !== sandbox.name && knownNames.has(parent)) {
      return parent;
    }
  }
  return null;
}

function countDescendants(
  name: string,
  childrenMap: ReadonlyMap<string, readonly string[]>,
  visiting = new Set<string>(),
): number {
  const children = childrenMap.get(name);
  if (!children || children.length === 0) return 0;
  let total = 0;
  for (const child of children) {
    if (visiting.has(child)) continue;
    visiting.add(child);
    total += 1 + countDescendants(child, childrenMap, visiting);
  }
  return total;
}

export function buildSandboxTree(
  sandboxes: readonly SandboxEntry[],
  profiles: readonly SandboxProfileInfo[],
  catalog: SandboxPluginCatalog,
  allSandboxes: readonly SandboxEntry[] = sandboxes,
): readonly SandboxTreeNode[] {
  if (sandboxes.length === 0) return [];

  const allNames = new Set(allSandboxes.map((entry) => entry.name));
  const allChildren = new Map<string, string[]>();
  for (const entry of allSandboxes) {
    const parent = parentNameForSandbox(entry, profiles, catalog, allNames);
    if (parent) {
      const list = allChildren.get(parent) ?? [];
      list.push(entry.name);
      allChildren.set(parent, list);
    }
  }

  const visibleByName = new Map(sandboxes.map((entry) => [entry.name, entry] as const));
  const visibleNames = new Set(visibleByName.keys());
  const visibleChildren = new Map<string, SandboxEntry[]>();
  const parentByName = new Map<string, string | null>();
  const roots: SandboxEntry[] = [];

  for (const entry of sandboxes) {
    const parent = parentNameForSandbox(entry, profiles, catalog, visibleNames);
    parentByName.set(entry.name, parent);
    if (parent) {
      const list = visibleChildren.get(parent) ?? [];
      list.push(entry);
      visibleChildren.set(parent, list);
    } else {
      roots.push(entry);
    }
  }

  const ordered: SandboxTreeNode[] = [];
  const emitted = new Set<string>();

  const visit = (entry: SandboxEntry, depth: number) => {
    if (emitted.has(entry.name)) return;
    emitted.add(entry.name);
    ordered.push({
      sandbox: entry,
      depth,
      parentName: parentByName.get(entry.name) ?? null,
      descendantCount: countDescendants(entry.name, allChildren, new Set([entry.name])),
    });
    for (const child of visibleChildren.get(entry.name) ?? []) {
      visit(child, depth + 1);
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }
  for (const entry of sandboxes) {
    if (!emitted.has(entry.name)) {
      visit(entry, 0);
    }
  }

  return ordered;
}
