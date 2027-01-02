import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { isAtomCommandInterrupted, squashAtomCommandFailure } from "./state/runtime.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { msg, part, plural, type M, type Msg } from "gt-i18n";

/**
 * Settings that list one thing per row (an MCP server, a provider account) and its state on every
 * environment. Nothing here knows what the rows are.
 */
export interface MatrixEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly online: boolean;
}

export type MatrixState =
  /** `text` replaces the usual word for it. */
  | { readonly kind: "on" | "off" | "none"; readonly text?: string | Msg }
  | { readonly kind: "offline" }
  | { readonly kind: "sign-in"; readonly text?: string | Msg }
  /** When a client last connected; `now` while it is. */
  | { readonly kind: "time"; readonly text: string | Msg; readonly now: boolean }
  /** Asks for access there. */
  | { readonly kind: "waiting" }
  /** Not read yet, or the read failed. Never shown as "Not added". */
  | { readonly kind: "unknown"; readonly failed: boolean; readonly text?: string | Msg }
  /** `text` says what failed, when more is known than that it failed to start. */
  | { readonly kind: "failed"; readonly text?: string | Msg }
  /** Only in these agents' own configs. */
  | {
      readonly kind: "found";
      readonly agents: ReadonlyArray<{ readonly driver: string; readonly label: string }>;
    };

export interface MatrixRow {
  readonly key: string;
  readonly name: string;
  /** A second line that tells it from a row with the same name, such as its project. */
  readonly detail?: string | undefined;
  readonly detailTone?: "warning";
  /** Replaces a plain row's trailing text; null for none. */
  readonly count?: string | Msg | null;
  /** The name and second line for the grid, whose first column is narrow, when they differ. */
  readonly grid?: { readonly name: string; readonly detail: string } | undefined;
  readonly states: ReadonlyMap<EnvironmentId, MatrixState>;
  /** The environments that have it, on or off. */
  readonly added: ReadonlySet<EnvironmentId>;
}

/** Small text right after a plain row's name, such as a version. */
export interface MatrixAside {
  readonly text: string;
  /** Marks a version that can or should be replaced, or one that could not be checked. */
  readonly notice: {
    readonly tone: "warning" | "muted";
    readonly text: string;
    readonly isUpdate: boolean;
  } | null;
}

/** The environments the filter counts, offline ones included and ones switched off left out. */
export const matrixEnvironmentIds = (
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
  selected: ReadonlySet<EnvironmentId> | null,
): EnvironmentId[] =>
  [...presentations].flatMap(([id, { entry }]) =>
    entry.enabled && (selected === null || selected.has(id)) ? [id] : [],
  );

const NONE: MatrixState = { kind: "none" };
const OFFLINE: MatrixState = { kind: "offline" };

export const matrixState = (
  row: Pick<MatrixRow, "states">,
  environment: MatrixEnvironment,
): MatrixState =>
  environment.online ? (row.states.get(environment.environmentId) ?? NONE) : OFFLINE;

export const needsAttention = (state: MatrixState) =>
  state.kind === "failed" || state.kind === "sign-in" || state.kind === "waiting";

/** Rows that need something come first, then by name. */
export function sortMatrixRows<Row extends MatrixRow>(rows: ReadonlyArray<Row>): Row[] {
  const rank = (row: Row) => ([...row.states.values()].some(needsAttention) ? 0 : 1);
  return [...rows].sort(
    (left, right) =>
      rank(left) - rank(right) ||
      left.name.localeCompare(right.name) ||
      (left.detail ?? "").localeCompare(right.detail ?? ""),
  );
}

/**
 * The cells of each row, by its key: what `keyOf` calls the same thing is one row on every
 * environment. An environment can have it twice, such as with two keys. Saved IDs then tell the
 * rows apart, so nothing done to a row reaches an entry it doesn't show, now or once one is gone.
 */
export function matrixCells<
  Cell extends { readonly environment: MatrixEnvironment; readonly id: string },
>(
  cells: ReadonlyArray<Cell>,
  keyOf: (cell: Cell) => string,
): ReadonlyMap<string, ReadonlyArray<Cell>> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const keyed = cells.map((cell) => {
    const key = keyOf(cell);
    const here = JSON.stringify([cell.environment.environmentId, key]);
    if (seen.has(here)) repeated.add(key);
    seen.add(here);
    return { key, cell };
  });
  const rows = new Map<string, Cell[]>();
  for (const { key, cell } of keyed) {
    const rowKey = repeated.has(key) ? JSON.stringify([key, cell.id]) : key;
    const row = rows.get(rowKey);
    if (row === undefined) rows.set(rowKey, [cell]);
    else row.push(cell);
  }
  return rows;
}

/** What a row's own page remembers of it. */
export interface MatrixPage {
  readonly key: string;
  /** The environment and ID of each entry it showed last. Empty until it was found. */
  readonly places: ReadonlyArray<string>;
  /** Kept for the title while the page slides away after Remove. */
  readonly name: string;
}

export const matrixPage = (key: string): MatrixPage => ({ key, places: [], name: "" });

/**
 * The row a page shows, and what to remember of it, which is `page` itself while nothing changed.
 * An edit changes the row's key, and another entry can get the key of one that is gone, so once
 * found the page only shows a row that has an entry it showed before.
 */
export function followMatrixRow<
  Row extends MatrixRow & {
    readonly cells: ReadonlyArray<{
      readonly environment: MatrixEnvironment;
      readonly id: string;
    }>;
  },
>(
  rows: ReadonlyArray<Row>,
  page: MatrixPage,
): { readonly row: Row | undefined; readonly page: MatrixPage } {
  const placesOf = ({ cells }: Row) =>
    cells.map(({ environment, id }) => `${environment.environmentId}:${id}`);
  const shown =
    page.places.length === 0
      ? rows
      : page.places.flatMap((place) => rows.filter((row) => placesOf(row).includes(place)));
  const row =
    shown.find(({ key }) => key === page.key) ?? (page.places.length === 0 ? undefined : shown[0]);
  if (row === undefined) return { row, page };
  const next = { key: row.key, places: placesOf(row), name: row.name };
  return {
    row,
    page: JSON.stringify(next) === JSON.stringify(page) ? page : next,
  };
}

/** A row's environments for its page: what needs you first, offline ones last. */
export function sortMatrixEnvironments<Environment extends MatrixEnvironment>(
  row: Pick<MatrixRow, "states">,
  environments: ReadonlyArray<Environment>,
): Environment[] {
  const rank = (environment: Environment) =>
    !environment.online ? 2 : needsAttention(matrixState(row, environment)) ? 0 : 1;
  return [...environments].sort((left, right) => rank(left) - rank(right));
}

export function matrixStateLabel(state: MatrixState): string | Msg {
  switch (state.kind) {
    case "on":
      return state.text ?? msg({ context: "state on one environment" })`On`;
    case "off":
      return state.text ?? msg({ context: "state on one environment" })`Off`;
    case "none":
      return state.text ?? msg("Not added");
    case "time":
      return state.text;
    case "waiting":
      return msg("Wants access");
    case "offline":
      return msg({ context: "state of an environment" })`Offline`;
    case "sign-in":
      return state.text ?? msg({ context: "state on one environment" })`Needs sign-in`;
    case "unknown":
      return state.text ?? (state.failed ? msg("Couldn't check") : msg("Checking…"));
    case "failed":
      return state.text ?? msg("Failed to start");
    case "found":
      return msg`Found in ${{ agents: state.agents.map(({ label }) => label).join(", ") }}`;
  }
}

/** What a screen reader says for a row: its name, then its state on every environment. */
export function matrixRowLabel(
  row: MatrixRow,
  environments: ReadonlyArray<MatrixEnvironment>,
  resolve: M,
): string {
  // A shorter grid name splits the full name across both lines.
  const { grid } = row;
  const detail =
    row.detail ?? (grid?.name === row.name && grid.detail !== row.name ? grid.detail : undefined);
  return [
    row.name,
    ...(detail === undefined ? [] : [detail]),
    ...environments.map((environment) => {
      const state = resolve(matrixStateLabel(matrixState(row, environment)));
      return environments.length === 1 ? state : `${environment.label}: ${state}`;
    }),
  ].join(", ");
}

// The last column's cells are centred, so the card needs little padding after them.
const CARD_PADDING = 20;
// Both include the row's icon.
const MIN_NAME = 148;
const ROOMY_NAME = 180;
const LABEL_COLUMN = 56;
const MAX_COLUMN = 104;

/** The grid's column width, or null when labelled columns don't fit and plain rows take over. */
export function matrixColumnWidth(
  cardWidth: number,
  columns: number,
  fontScale: number,
): number | null {
  if (columns < 2 || cardWidth === 0) return null;
  const scale = Math.max(1, fontScale);
  const available = cardWidth - CARD_PADDING;
  const widest = Math.floor((available - MIN_NAME * scale) / columns);
  const narrowest = Math.ceil(LABEL_COLUMN * scale);
  if (widest < narrowest) return null;
  const roomy = Math.floor((available - ROOMY_NAME * scale) / columns);
  return Math.max(narrowest, Math.min(MAX_COLUMN, roomy));
}

/** "Maya's MacBook Pro" reads as "MacBook Pro" while that stays unique. */
export function matrixColumnLabels(
  environments: ReadonlyArray<Pick<MatrixEnvironment, "label">>,
): string[] {
  const short = environments.map(({ label }) => label.replace(/^.+?['’]s\s+/, ""));
  return environments.map(({ label }, index) =>
    short.filter((other) => other === short[index]).length > 1 ? label : short[index]!,
  );
}

/** A table row for something each environment reports on, whose plain row says it in a sentence. */
export const reportedMatrixRow = (
  key: string,
  name: string,
  cells: ReadonlyArray<{ readonly environment: MatrixEnvironment; readonly state: MatrixState }>,
): MatrixRow => ({
  key,
  name,
  count: null,
  states: new Map(cells.map(({ environment, state }) => [environment.environmentId, state])),
  added: new Set(
    cells.flatMap(({ environment, state }) =>
      state.kind === "on" ? [environment.environmentId] : [],
    ),
  ),
});

/** A plain row's trailing text: how many environments have it, or which one. */
export function matrixCount(
  row: MatrixRow,
  environments: ReadonlyArray<MatrixEnvironment>,
): string | Msg | undefined {
  if (row.count !== undefined) return row.count ?? undefined;
  if (row.detail !== undefined) return row.detail;
  const online = environments.filter((environment) => environment.online);
  const states = online.map((environment) => matrixState(row, environment));
  const added = online.filter((environment) => row.added.has(environment.environmentId));
  if (added.length === 0) {
    const unknown = states.find((state) => state.kind === "unknown");
    if (unknown !== undefined) return matrixStateLabel(unknown);
    return states.length > 0 && states.every((state) => state.kind === "off")
      ? matrixStateLabel({ kind: "off" })
      : matrixStateLabel(states.find((state) => state.kind === "none") ?? NONE);
  }
  if (online.length === 1) {
    const state = states[0]!;
    return state.kind === "off" || state.kind === "unknown" ? matrixStateLabel(state) : undefined;
  }
  return added.length === 1
    ? added[0]!.label
    : msg`${{ count: added.length }} of ${{ total: online.length }}`;
}

/** Where a row waits for a sign-in, or null when nowhere does. */
export function matrixSignInNote(
  row: Pick<MatrixRow, "states">,
  online: ReadonlyArray<MatrixEnvironment>,
): string | Msg | null {
  const waiting = online.filter((environment) => matrixState(row, environment).kind === "sign-in");
  if (waiting.length === 0) return null;
  return online.length === 1
    ? matrixStateLabel({ kind: "sign-in" })
    : waiting.length === 1
      ? msg`Needs sign-in on ${{ environment: waiting[0]!.label }}`
      : msg`Needs sign-in on ${{ count: waiting.length }} environments`;
}

/** The one environment that differs from the rest; between two, the one that isn't `good`. */
export function oddCellOut<Cell extends { readonly state: string }>(
  cells: ReadonlyArray<Cell>,
  good: Cell["state"],
): Cell | undefined {
  const byState = new Map<string, Cell[]>();
  for (const cell of cells) byState.set(cell.state, [...(byState.get(cell.state) ?? []), cell]);
  if (byState.size !== 2) return undefined;
  const odd = [...byState.values()].filter((group) => group.length === 1).map(([cell]) => cell!);
  return odd.find(({ state }) => state !== good) ?? odd[0];
}

export type WrittenEnvironment = Pick<MatrixEnvironment, "environmentId" | "label">;

/** What a write to several environments left behind. */
export interface EnvironmentWriteOutcome<Environment extends WrittenEnvironment> {
  readonly saved: ReadonlyArray<Environment>;
  readonly failed: ReadonlyArray<{
    readonly environment: Environment;
    /** Absent for a write that was refused or interrupted. */
    readonly error?: unknown;
    readonly reason: (resolve: M) => string;
    /** Nothing was sent. */
    readonly refused?: true;
  }>;
}

/** A write that a check stopped before anything was sent. */
export interface RefusedWrite {
  readonly refused: string | Msg;
}

/** One write per environment, all at once; one that fails doesn't stop the others. */
export async function writeToEnvironments<Environment extends WrittenEnvironment>(
  environments: ReadonlyArray<Environment>,
  write: (environment: Environment) => Promise<AtomCommandResult<unknown, unknown> | RefusedWrite>,
): Promise<EnvironmentWriteOutcome<Environment>> {
  const results = await Promise.all(
    environments.map(async (environment) => ({ environment, result: await write(environment) })),
  );
  const saved: Environment[] = [];
  const failed: Array<EnvironmentWriteOutcome<Environment>["failed"][number]> = [];
  for (const { environment, result } of results) {
    if ("refused" in result) {
      failed.push({
        environment,
        reason: (resolve) => resolve(result.refused),
        refused: true,
      });
    } else if (result._tag === "Success") {
      saved.push(environment);
    } else {
      // An interrupted write may not have landed, so it isn't reported as saved.
      const interrupted = isAtomCommandInterrupted(result);
      const error = interrupted ? null : squashAtomCommandFailure(result);
      failed.push({
        environment,
        ...(interrupted ? {} : { error }),
        reason: (resolve) =>
          interrupted
            ? resolve(msg("The connection dropped before this finished."))
            : (errorDisplayMessage(error, resolve) ??
              resolve(msg("The environment request failed."))),
      });
    }
  }
  return { saved, failed };
}

/** Which environments took a write and which didn't, or null when all of them did. */
export function environmentWriteFailure(
  { saved, failed }: EnvironmentWriteOutcome<WrittenEnvironment>,
  resolve: M,
): { readonly title: string; readonly message: string } | null {
  if (failed.length === 0) return null;
  if (saved.length === 0 && failed.length === 1) {
    return {
      title: resolve(msg("The settings could not be saved.")),
      message: failed[0]!.reason(resolve),
    };
  }
  return {
    title: resolve(
      msg`${plural(
        { count: failed.length },
        {
          one: part`Not saved on ${{ count: failed.length }} environment`,
          other: part`Not saved on ${{ count: failed.length }} environments`,
        },
      )}`,
    ),
    message: [
      ...failed.map(({ environment, reason }) => `${environment.label}: ${reason(resolve)}`),
      ...(saved.length === 0
        ? []
        : [
            resolve(msg`Saved on: ${{ environments: saved.map(({ label }) => label).join(", ") }}`),
          ]),
    ].join("\n"),
  };
}
