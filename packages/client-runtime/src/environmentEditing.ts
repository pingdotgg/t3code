import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_MACHINE_KINDS } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

const draftAtom = Atom.family((key: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`client:environment-draft:${key}`),
  ),
);

/** A name or address being typed, or null, kept while the app runs so going back loses nothing. */
export const environmentDraftAtom = (
  environmentId: EnvironmentId,
  field: "name" | `address:${string}`,
) => draftAtom(`${environmentId}\n${field}`);

/** Where the environment's icon is on its page. */
export interface IconPickerAnchor {
  readonly centerX: number;
  readonly bottom: number;
  readonly pageWidth: number;
}

interface WindowFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export const iconPickerAnchor = (icon: WindowFrame, page: WindowFrame): IconPickerAnchor => ({
  centerX: icon.x - page.x + icon.width / 2,
  bottom: icon.y - page.y + icon.height,
  pageWidth: page.width,
});

/** The icon the open picker hangs from, or null while it is closed. */
export const iconPickerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<IconPickerAnchor | null>(null).pipe(
    Atom.withLabel(`client:environment-icon-picker:${environmentId}`),
  ),
);

export const savingNameAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`client:environment-saving-name:${environmentId}`)),
);

/** Whether the name is a field now. A name typed before the picker opened waits until it closes. */
export const renamingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentDraftAtom(environmentId, "name")) !== null &&
      get(iconPickerAtom(environmentId)) === null,
  ).pipe(Atom.withLabel(`client:environment-renaming:${environmentId}`)),
);

const COLUMNS = 4;
const PAGE_MARGIN = 12;
const MAX_WIDTH = 320;

/** The picker's sizes. They are fixed, so it can be placed before it is drawn. */
export const ICON_PICKER = {
  padding: 14,
  cellHeight: 72,
  rowGap: 6,
  openMs: 200,
  closeMs: 120,
  opensFrom: 0.88,
  closesTo: 0.95,
  rows: Array.from({ length: Math.ceil(ENVIRONMENT_MACHINE_KINDS.length / COLUMNS) }, (_, row) =>
    ENVIRONMENT_MACHINE_KINDS.slice(row * COLUMNS, (row + 1) * COLUMNS),
  ),
} as const;

/** A card centered under the icon and kept inside the page. */
export function iconPickerFrame({ centerX, bottom, pageWidth }: IconPickerAnchor) {
  const { padding, cellHeight, rowGap, rows } = ICON_PICKER;
  const width = Math.min(MAX_WIDTH, pageWidth - 2 * PAGE_MARGIN);
  return {
    left: Math.min(Math.max(PAGE_MARGIN, centerX - width / 2), pageWidth - PAGE_MARGIN - width),
    top: bottom + 8,
    width,
    height: 2 * padding + rows.length * cellHeight + (rows.length - 1) * rowGap,
    cellWidth: (width - 2 * padding) / COLUMNS,
  };
}
