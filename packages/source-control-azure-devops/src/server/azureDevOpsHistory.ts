/**
 * A work item's history as a board replays it, read out of the `wit` updates of one item. Each
 * update carries only the fields it changed, as `oldValue` and `newValue`; the first carries the
 * values the item was created with, as `newValue` alone.
 *
 * @module source-control-azure-devops/server/azureDevOpsHistory
 */
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { IssueHistoryField, IssueHistoryTransition } from "@t3tools/contracts";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";

import { identityLogin } from "./azureDevOpsIssueJson.ts";

const FieldChange = Schema.Struct({
  oldValue: Schema.optional(Schema.Unknown),
  newValue: Schema.optional(Schema.Unknown),
});

const Update = Schema.Struct({
  id: Schema.Int,
  rev: Schema.optional(Schema.Int),
  revisedDate: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, FieldChange))),
});

const decodePage = decodeJsonResult(
  Schema.Struct({ value: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))) }),
);
const decodeUpdate = Schema.decodeUnknownExit(Update);

type DecodeFailure =
  ReturnType<typeof decodePage> extends Result.Result<unknown, infer E> ? E : never;

/**
 * Where each replayed field lives. A board column is `System.BoardColumn` on current
 * organizations; older ones record it only in a per-board `WEF_<guid>_Kanban.Column` field,
 * which is read when the first is absent from an update.
 */
const FIELDS: ReadonlyArray<readonly [IssueHistoryField, string]> = [
  ["state", "System.State"],
  ["boardColumn", "System.BoardColumn"],
  ["iteration", "System.IterationPath"],
  ["assignee", "System.AssignedTo"],
];
const KANBAN_COLUMN = /^WEF_[0-9A-F]+_Kanban\.Column$/i;
const STORY_POINTS = "Microsoft.VSTS.Scheduling.StoryPoints";
const EFFORT = "Microsoft.VSTS.Scheduling.Effort";
/** The CMMI process sizes requirements here instead. */
const SIZE = "Microsoft.VSTS.Scheduling.Size";

export interface HistoryPage {
  /** Updates the page held, read or not, so a full page asks for the next. */
  readonly count: number;
  readonly transitions: ReadonlyArray<IssueHistoryTransition>;
  /** The newest size this page set, undefined where it set none, null where it cleared it. */
  readonly storyPoints?: number | null;
  readonly effort?: number | null;
}

function text(value: unknown, field: IssueHistoryField): string | null {
  if (value === undefined || value === null) return null;
  if (field === "assignee") return identityLogin(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function size(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The replayed fields' changes on one page of updates, oldest first. An update is dated by the
 * changed date it sets; `revisedDate` is when the revision was superseded, so it is a fallback.
 */
export function decodeHistoryPage(raw: string): Result.Result<HistoryPage, DecodeFailure> {
  return Result.map(decodePage(raw), (page) => {
    const transitions: IssueHistoryTransition[] = [];
    let storyPoints: number | null | undefined;
    let effort: number | null | undefined;
    for (const entry of page.value ?? []) {
      const update = decodeUpdate(entry);
      if (Exit.isFailure(update)) continue;
      const fields = update.value.fields ?? {};
      const changed = fields["System.ChangedDate"]?.newValue;
      const at = typeof changed === "string" ? changed : update.value.revisedDate;
      if (at === undefined) continue;
      for (const [field, name] of FIELDS) {
        let change = fields[name];
        if (change === undefined && field === "boardColumn") {
          const legacy = Object.keys(fields).find((key) => KANBAN_COLUMN.test(key));
          change = legacy === undefined ? undefined : fields[legacy];
        }
        if (change === undefined || !("newValue" in change || "oldValue" in change)) continue;
        const from = text(change.oldValue, field);
        const to = text(change.newValue, field);
        // A first value that is empty, or a change that changed nothing readable, is no step.
        if (from === to) continue;
        transitions.push({ at, field, from, to });
      }
      const points = fields[STORY_POINTS] ?? fields[SIZE];
      if (points !== undefined) storyPoints = size(points.newValue);
      if (fields[EFFORT] !== undefined) effort = size(fields[EFFORT].newValue);
    }
    return {
      count: (page.value ?? []).length,
      transitions,
      ...(storyPoints === undefined ? {} : { storyPoints }),
      ...(effort === undefined ? {} : { effort }),
    };
  });
}
