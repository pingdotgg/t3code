import type { CardLight, ColumnGroup, SpecColumn } from "./types.ts";
import {
  getAncestors,
  getDescendants,
  getSection,
  getSiblings,
  type SpecWorkspace,
} from "./workspace.ts";

export function buildColumns(spec: SpecWorkspace): SpecColumn[] {
  const columns: SpecColumn[] = [];
  const columnAt = (depth: number): SpecColumn => {
    while (columns.length <= depth) columns.push({ depth: columns.length, groups: [] });
    return columns[depth]!;
  };
  for (const chapter of spec.chapters) {
    columnAt(0).groups.push({
      key: `${chapter.key}#`,
      chapterKey: chapter.key,
      parentRef: null,
      label: chapter.path,
      preamble: chapter.preamble || null,
      sections: [],
    });
    for (const section of chapter.sections) {
      const column = columnAt(section.depth);
      const key = `${chapter.key}#${section.parentId ?? ""}`;
      const last = column.groups[column.groups.length - 1];
      if (last && last.key === key) {
        last.sections.push(section);
        continue;
      }
      column.groups.push({
        key,
        chapterKey: chapter.key,
        parentRef: `${chapter.key}#${section.parentId}`,
        label: null,
        preamble: null,
        sections: [section],
      });
    }
  }
  return columns;
}

const ordersBySpec = new WeakMap<SpecWorkspace, Map<string, number>>();

function sectionOrder(spec: SpecWorkspace): Map<string, number> {
  const known = ordersBySpec.get(spec);
  if (known) return known;
  const order = new Map(spec.sections.map((section, index) => [section.ref, index]));
  ordersBySpec.set(spec, order);
  return order;
}

export function withChildSlot(
  columns: SpecColumn[],
  spec: SpecWorkspace,
  ref: string | null,
): SpecColumn[] {
  const parent = getSection(spec, ref);
  if (!parent || parent.level >= 6) return columns;
  const depth = parent.depth + 1;
  const column = columns[depth];
  const waiting: ColumnGroup = {
    key: `${parent.ref}/slot`,
    chapterKey: parent.chapterKey,
    parentRef: parent.ref,
    label: null,
    preamble: null,
    sections: [],
    slot: parent.ref,
  };
  if (!column) return [...columns, { depth, groups: [waiting] }];

  const beneath = column.groups.findIndex((group) => group.parentRef === parent.ref);
  if (beneath !== -1) {
    const groups = column.groups.map((group, index) =>
      index === beneath ? { ...group, slot: parent.ref } : group,
    );
    return columns.map((other) => (other === column ? { ...column, groups } : other));
  }

  const order = sectionOrder(spec);
  const place = order.get(parent.ref) ?? 0;
  const after = column.groups.findIndex(
    (group) => (order.get(group.sections[0]?.ref ?? "") ?? -1) > place,
  );
  const at = after === -1 ? column.groups.length : after;
  const groups = [...column.groups.slice(0, at), waiting, ...column.groups.slice(at)];
  return columns.map((other) => (other === column ? { ...column, groups } : other));
}

export function columnNeighbor(
  spec: SpecWorkspace,
  ref: string | null,
  direction: "up" | "down",
): string | null {
  const current = getSection(spec, ref);
  if (!current) return spec.sections[0]?.ref ?? null;
  const column = spec.sections.filter((s) => s.depth === current.depth);
  const next = column[column.indexOf(current) + (direction === "up" ? -1 : 1)];
  return next ? next.ref : null;
}

export function cardLights(
  spec: SpecWorkspace,
  selectedRef: string | null,
): Map<string, CardLight> {
  const lights = new Map<string, CardLight>();
  const selected = getSection(spec, selectedRef);
  if (!selected) return lights;
  for (const sibling of getSiblings(spec, selected)) lights.set(sibling.ref, "near");
  for (const ancestor of getAncestors(spec, selected)) lights.set(ancestor.ref, "lineage");
  for (const below of getDescendants(spec, selected)) lights.set(below.ref, "within");
  lights.set(selected.ref, "selected");
  return lights;
}

export function alignmentTargets(
  spec: SpecWorkspace,
  selectedRef: string | null,
): Map<number, string[]> {
  const targets = new Map<number, string[]>();
  const selected = getSection(spec, selectedRef);
  if (!selected) return targets;
  for (const ancestor of getAncestors(spec, selected)) targets.set(ancestor.depth, [ancestor.ref]);
  targets.set(selected.depth, [selected.ref]);
  for (const below of getDescendants(spec, selected)) {
    targets.set(below.depth, [...(targets.get(below.depth) ?? []), below.ref]);
  }
  return targets;
}
