/**
 * Decoders for Azure DevOps work items as `az boards` and the `wit` REST area answer them. Azure
 * keeps everything under `fields`, keyed by reference name, and a project may add fields of its
 * own, so only the ones every work item type carries are read.
 *
 * @module source-control-azure-devops/server/azureDevOpsIssueJson
 */
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueAttachment,
  IssueComment,
  IssueEvent,
  IssueEventChange,
  IssueLabel,
  IssueReaction,
  IssueReactionContent,
  IssueState,
} from "@t3tools/contracts";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import type { TrackerIssueSummary } from "@t3tools/source-control-core/server/IssueTracker";

/**
 * Lowercased names of the states a project treats as finished, read by `closedStateNames`;
 * `resolved` names those among them in the Resolved category, which the board shows as open.
 */
export type ClosedStates = ReadonlySet<string> & { readonly resolved?: ReadonlySet<string> };

/** The finished states of Azure's stock processes, for a project whose types report none. */
const STOCK_CLOSED_STATES: ClosedStates = Object.assign(
  new Set(["closed", "done", "removed", "resolved", "completed"]),
  { resolved: new Set(["resolved"]) },
);

const FINISHED_CATEGORIES: ReadonlySet<string> = new Set(["Resolved", "Completed", "Removed"]);

/** The stock Basic, Agile and Scrum states, for a work item whose type reports none. */
const STOCK_STATES: ReadonlyArray<IssueState> = [
  { category: "open", name: "New" },
  { category: "open", name: "To Do" },
  { category: "open", name: "Active" },
  { category: "open", name: "Doing" },
  { category: "closed", name: "Resolved" },
  { category: "closed", name: "Done" },
  { category: "closed", name: "Closed" },
  { category: "closed", name: "Removed" },
];

type WorkItemTypes = ReadonlyArray<{
  readonly name: string;
  readonly states?: ReadonlyArray<{ readonly name: string; readonly category: string }> | undefined;
}>;

/**
 * A project's finished states, from its work item types' state categories. Custom processes
 * name their own columns, so the category, not the name, says whether one is finished.
 */
export function closedStateNames(types: WorkItemTypes): ClosedStates {
  const names = types.flatMap((type) =>
    (type.states ?? []).flatMap((state) =>
      FINISHED_CATEGORIES.has(state.category) ? [state.name.toLowerCase()] : [],
    ),
  );
  if (names.length === 0) return STOCK_CLOSED_STATES;
  const resolved = types.flatMap((type) =>
    (type.states ?? []).flatMap((state) =>
      state.category === "Resolved" ? [state.name.toLowerCase()] : [],
    ),
  );
  return Object.assign(new Set(names), { resolved: new Set(resolved) });
}

const Identity = Schema.Struct({
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  uniqueName: Schema.optional(Schema.NullOr(Schema.String)),
  imageUrl: Schema.optional(Schema.NullOr(Schema.String)),
});

/** WIQL answers an identity as an object; a project rule can leave a plain "Name <email>" string. */
const IdentityValue = Schema.NullOr(Schema.Union([Identity, Schema.String]));

const Fields = Schema.Struct({
  "System.CommentCount": Schema.optional(Schema.NullOr(Schema.Int)),
  "System.Title": Schema.optional(Schema.NullOr(Schema.String)),
  "System.State": Schema.optional(Schema.NullOr(Schema.String)),
  "System.CreatedDate": Schema.optional(Schema.NullOr(Schema.String)),
  "System.ChangedDate": Schema.optional(Schema.NullOr(Schema.String)),
  "Microsoft.VSTS.Common.ClosedDate": Schema.optional(Schema.NullOr(Schema.String)),
  "System.Description": Schema.optional(Schema.NullOr(Schema.String)),
  "Microsoft.VSTS.TCM.ReproSteps": Schema.optional(Schema.NullOr(Schema.String)),
  "Microsoft.VSTS.Common.AcceptanceCriteria": Schema.optional(Schema.NullOr(Schema.String)),
  "System.Tags": Schema.optional(Schema.NullOr(Schema.String)),
  "System.TeamProject": Schema.optional(Schema.NullOr(Schema.String)),
  "System.WorkItemType": Schema.optional(Schema.NullOr(Schema.String)),
  // Read loosely: a process can redefine them, and one odd value must not drop the row.
  "System.BoardColumn": Schema.optional(Schema.Unknown),
  "System.AreaPath": Schema.optional(Schema.Unknown),
  "System.Parent": Schema.optional(Schema.Unknown),
  "System.IterationPath": Schema.optional(Schema.Unknown),
  "Microsoft.VSTS.Common.Priority": Schema.optional(Schema.Unknown),
  "System.CreatedBy": Schema.optional(IdentityValue),
  "System.ChangedBy": Schema.optional(IdentityValue),
  "System.AssignedTo": Schema.optional(IdentityValue),
});

const Relation = Schema.Struct({
  rel: Schema.String,
  url: Schema.String,
  attributes: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.Unknown),
        resourceSize: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});

const WorkItem = Schema.Struct({
  id: Schema.Int,
  url: Schema.optional(Schema.NullOr(Schema.String)),
  fields: Schema.optional(Schema.NullOr(Fields)),
  relations: Schema.optional(Schema.NullOr(Schema.Array(Relation))),
});

const decodeWorkItemEntry = Schema.decodeUnknownExit(WorkItem);
const decodeWorkItemList = decodeJsonResult(
  Schema.Struct({ value: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))) }),
);
const decodeWorkItem = decodeJsonResult(WorkItem);

type DecodeFailure =
  ReturnType<typeof decodeWorkItem> extends Result.Result<unknown, infer E> ? E : never;

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  return text.length > 0 ? text : null;
}

/**
 * The organization link `az` returns addresses the REST resource, which is not a page anybody can
 * open. The one a reader wants is the board's own item, which Azure spells this way.
 */
function browserUrl(
  apiUrl: string | null | undefined,
  id: number,
  project: string | null,
): string | null {
  if (apiUrl === null || apiUrl === undefined || project === null) return null;
  const match = /^(https?:\/\/([^/]+))(?:\/([^/]+))?(?:\/[^/]+)?\/_apis\/wit\/workItems\//i.exec(
    apiUrl,
  );
  if (match === null) return null;
  const [, origin, host, organization] = match;
  // A legacy organization is its hostname, so whatever the path starts with is a project.
  const base = host!.toLowerCase().endsWith(".visualstudio.com")
    ? origin
    : organization === undefined
      ? null
      : `${origin}/${organization}`;
  return base === null ? null : `${base}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
}

function toActor(value: typeof IdentityValue.Type | undefined): IssueActor | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const login = trimmed(value);
    return login === null ? null : { login, name: null, avatarUrl: null };
  }
  const login = trimmed(value.uniqueName) ?? trimmed(value.displayName);
  return login === null
    ? null
    : { login, name: trimmed(value.displayName), avatarUrl: trimmed(value.imageUrl) };
}

function toIssueState(name: string | null | undefined, closed: ClosedStates): IssueState {
  const state = trimmed(name) ?? "New";
  return { category: closed.has(state.toLowerCase()) ? "closed" : "open", name: state };
}

/** Azure keeps tags as one `; `-separated string, with no colour anywhere. */
function toLabels(tags: string | null | undefined): ReadonlyArray<IssueLabel> {
  return [...new Set((tags ?? "").split(";").flatMap((tag) => trimmed(tag) ?? []))].map((name) => ({
    name,
    color: null,
  }));
}

/** The field a work item keeps its text in, which is the one an edit of its body writes. */
export type BodyField = "System.Description" | "Microsoft.VSTS.TCM.ReproSteps";

export interface AzureDevOpsWorkItem extends TrackerIssueSummary {
  readonly body: string;
  readonly bodyField: BodyField;
  /** Only a type whose process has the field, and only when it holds text. */
  readonly acceptanceCriteria?: string;
  readonly project: string | null;
  readonly relations: ReadonlyArray<typeof Relation.Type>;
  /** Who made the latest revision, where the read carried `System.ChangedBy`. */
  readonly updatedBy?: IssueActor;
}

/** A Bug has Repro Steps where other types have a Description, and in Agile and CMMI no Description. */
export function bodyFieldOf(
  fields: Pick<
    typeof Fields.Type,
    "System.WorkItemType" | "System.Description" | "Microsoft.VSTS.TCM.ReproSteps"
  >,
): BodyField {
  const bug = trimmed(fields["System.WorkItemType"])?.toLowerCase() === "bug";
  return trimmed(fields["System.Description"]) === null &&
    (bug || trimmed(fields["Microsoft.VSTS.TCM.ReproSteps"]) !== null)
    ? "Microsoft.VSTS.TCM.ReproSteps"
    : "System.Description";
}

/** Null for a row this cannot place: no title, no dates, or no project to build a link from. */
function toWorkItem(raw: typeof WorkItem.Type, closed: ClosedStates): AzureDevOpsWorkItem | null {
  const fields = raw.fields ?? {};
  const title = trimmed(fields["System.Title"]);
  const createdAt = trimmed(fields["System.CreatedDate"]);
  const updatedAt = trimmed(fields["System.ChangedDate"]) ?? createdAt;
  const project = trimmed(fields["System.TeamProject"]);
  const url = browserUrl(raw.url, raw.id, project);
  if (raw.id <= 0 || title === null || createdAt === null || updatedAt === null || url === null) {
    return null;
  }
  const assignee = toActor(fields["System.AssignedTo"]);
  const updatedBy = toActor(fields["System.ChangedBy"]);
  const bodyField = bodyFieldOf(fields);
  const acceptanceCriteria = trimmed(fields["Microsoft.VSTS.Common.AcceptanceCriteria"]);
  const workItemType = trimmed(fields["System.WorkItemType"]);
  const priority = wholeNumber(fields["Microsoft.VSTS.Common.Priority"], 1_000);
  const parent = wholeNumber(fields["System.Parent"], 2_147_483_647);
  const boardColumn =
    typeof fields["System.BoardColumn"] === "string" ? trimmed(fields["System.BoardColumn"]) : null;
  const areaPath =
    typeof fields["System.AreaPath"] === "string" ? trimmed(fields["System.AreaPath"]) : null;
  const iteration =
    typeof fields["System.IterationPath"] === "string"
      ? trimmed(fields["System.IterationPath"].split("\\").at(-1))
      : null;
  return {
    key: String(raw.id),
    displayKey: `#${raw.id}`,
    title,
    url,
    author: toActor(fields["System.CreatedBy"]),
    state: toIssueState(fields["System.State"], closed),
    createdAt,
    updatedAt,
    closedAt: trimmed(fields["Microsoft.VSTS.Common.ClosedDate"]),
    assignees: assignee === null ? [] : [assignee],
    labels: toLabels(fields["System.Tags"]),
    commentCount: Math.max(0, fields["System.CommentCount"] ?? 0),
    body: fields[bodyField] ?? "",
    bodyField,
    ...(acceptanceCriteria === null ? {} : { acceptanceCriteria }),
    project,
    ...(workItemType === null ? {} : { workItemType }),
    ...(priority === null ? {} : { priority }),
    ...(parent === null || parent === 0 ? {} : { parentKey: String(parent) }),
    ...(boardColumn === null ? {} : { boardColumn }),
    ...(iteration === null ? {} : { iteration }),
    ...(areaPath === null ? {} : { areaPath }),
    relations: raw.relations ?? [],
    ...(updatedBy === null ? {} : { updatedBy }),
  };
}

/** A non-negative whole number no larger than `max`, or null for anything else. */
function wholeNumber(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

/**
 * The states a work item can be in: its own type's, in the order Azure lists them, which differ
 * per type and per process. The item's current state is always among them, even when the type
 * could not be read and the stock list stands in.
 */
export function workItemStates(
  types: WorkItemTypes,
  item: Pick<AzureDevOpsWorkItem, "workItemType" | "state">,
): ReadonlyArray<IssueState> {
  const type = types.find((entry) => entry.name.toLowerCase() === item.workItemType?.toLowerCase());
  const own = (type?.states ?? []).flatMap((state): ReadonlyArray<IssueState> => {
    const name = trimmed(state.name);
    return name === null
      ? []
      : [{ category: FINISHED_CATEGORIES.has(state.category) ? "closed" : "open", name }];
  });
  const states = own.length === 0 ? STOCK_STATES : own;
  return states.some((state) => state.name === item.state.name) ? states : [...states, item.state];
}

/** The `{ count, value }` page `wit/workitemsbatch` answers; a row this cannot place is skipped. */
export function decodeWorkItemsJson(
  raw: string,
  closed: ClosedStates,
): Result.Result<ReadonlyArray<AzureDevOpsWorkItem>, DecodeFailure> {
  return Result.map(decodeWorkItemList(raw), (page) =>
    (page.value ?? []).flatMap((entry) => {
      const item = decodeWorkItemEntry(entry);
      if (Exit.isFailure(item)) return [];
      return toWorkItem(item.value, closed) ?? [];
    }),
  );
}

/** Null where az answered with a work item this cannot place, which the caller reports as such. */
export function decodeWorkItemJson(
  raw: string,
  closed: ClosedStates,
): Result.Result<AzureDevOpsWorkItem | null, DecodeFailure> {
  return Result.map(decodeWorkItem(raw), (item) => toWorkItem(item, closed));
}

/** Azure names comment reactions after its own icons; the six it has map onto the contract's. */
const CONTENT_BY_REACTION: Readonly<Record<string, IssueReactionContent>> = {
  like: "thumbs-up",
  dislike: "thumbs-down",
  heart: "heart",
  hooray: "hooray",
  smile: "laugh",
  confused: "confused",
};

export function azureDevOpsReactionType(content: IssueReactionContent): string | null {
  return Object.entries(CONTENT_BY_REACTION).find(([, mapped]) => mapped === content)?.[0] ?? null;
}

const Comment = Schema.Struct({
  id: Schema.Int,
  text: Schema.optional(Schema.NullOr(Schema.String)),
  createdDate: Schema.String,
  createdBy: Schema.optional(Schema.NullOr(Identity)),
  isDeleted: Schema.optional(Schema.Boolean),
  reactions: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.String,
          count: Schema.Int,
          isCurrentUserEngaged: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  ),
});

const CommentsPage = Schema.Struct({
  comments: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  continuationToken: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeCommentsPage = decodeJsonResult(CommentsPage);
const decodeCommentEntry = Schema.decodeUnknownExit(Comment);

function toReactions(raw: (typeof Comment.Type)["reactions"]): ReadonlyArray<IssueReaction> {
  return (raw ?? []).flatMap((reaction) => {
    const content = CONTENT_BY_REACTION[reaction.type.toLowerCase()];
    return content === undefined || reaction.count <= 0
      ? []
      : [
          {
            content,
            count: reaction.count,
            // Azure counts reactions and says whether the reader is among them, but names nobody.
            actors: [],
            viewerHasReacted: reaction.isCurrentUserEngaged ?? false,
          },
        ];
  });
}

export function decodeCommentsJson(
  raw: string,
): Result.Result<
  { readonly comments: ReadonlyArray<IssueComment>; readonly nextCursor: string | null },
  DecodeFailure
> {
  return Result.map(decodeCommentsPage(raw), (page) => ({
    comments: (page.comments ?? []).flatMap((entry) => {
      const comment = decodeCommentEntry(entry);
      if (Exit.isFailure(comment) || comment.value.isDeleted === true) return [];
      return [
        {
          id: String(comment.value.id),
          author: toActor(comment.value.createdBy),
          body: comment.value.text ?? "",
          createdAt: comment.value.createdDate,
          url: null,
          reactions: toReactions(comment.value.reactions),
        },
      ];
    }),
    nextCursor: trimmed(page.continuationToken),
  }));
}

const FieldChange = Schema.Struct({
  oldValue: Schema.optional(Schema.Unknown),
  newValue: Schema.optional(Schema.Unknown),
});

const RelationChanges = Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown)));

const Update = Schema.Struct({
  id: Schema.Int,
  revisedDate: Schema.String,
  revisedBy: Schema.optional(Schema.NullOr(Identity)),
  fields: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, FieldChange))),
  relations: Schema.optional(
    Schema.NullOr(Schema.Struct({ added: RelationChanges, removed: RelationChanges })),
  ),
});
const decodeRelationEntry = Schema.decodeUnknownExit(Relation);

/** The last segment of an area or iteration path: `Vantage\Sprint 9` reads `Sprint 9`. */
function pathLeaf(value: string): string {
  return value.split("\\").at(-1) ?? value;
}

/**
 * The fields an `edited` event reports, in the order it lists them, with how each value reads.
 * Everything else a revision touches is bookkeeping (`System.Rev`, `Watermark`, `StackRank`, a
 * board's `WEF_…` copies of its column) or is reported elsewhere: state, title, tags and assignee
 * by their own events, and the parent by its link.
 */
const EDITED_FIELDS: ReadonlyArray<
  readonly [field: string, label: string, read: "text" | "path" | "body"]
> = [
  ["System.Reason", "Reason", "text"],
  ["System.BoardColumn", "Board column", "text"],
  ["System.IterationPath", "Iteration", "path"],
  ["System.AreaPath", "Area", "path"],
  ["Microsoft.VSTS.Common.Priority", "Priority", "text"],
  ["Microsoft.VSTS.Common.Severity", "Severity", "text"],
  ["Microsoft.VSTS.Scheduling.StoryPoints", "Story Points", "text"],
  ["Microsoft.VSTS.Scheduling.Effort", "Effort", "text"],
  ["Microsoft.VSTS.Scheduling.OriginalEstimate", "Original estimate", "text"],
  ["Microsoft.VSTS.Scheduling.RemainingWork", "Remaining work", "text"],
  ["Microsoft.VSTS.Scheduling.CompletedWork", "Completed work", "text"],
  ["System.Description", "Description", "body"],
  ["Microsoft.VSTS.Common.AcceptanceCriteria", "Acceptance Criteria", "body"],
  ["Microsoft.VSTS.TCM.ReproSteps", "Repro Steps", "body"],
];

function fieldText(value: unknown, read: "text" | "path" | "body"): string | undefined {
  const text =
    typeof value === "string"
      ? trimmed(read === "path" ? pathLeaf(value) : value)
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : null;
  return text ?? undefined;
}

/** The field changes of one revision worth a reader's time, each with the ends it has. */
function fieldChanges(
  fields: Readonly<Record<string, typeof FieldChange.Type>>,
): ReadonlyArray<IssueEventChange> {
  return EDITED_FIELDS.flatMap(([name, field, read]) => {
    const change = fields[name];
    if (change === undefined) return [];
    const previous = fieldText(change.oldValue, read);
    const value = fieldText(change.newValue, read);
    if (previous === value) return [];
    // Rich text has no before-and-after that fits a line, only that it was edited.
    if (read === "body") return [{ field }];
    return [
      {
        field,
        ...(previous === undefined ? {} : { previous }),
        ...(value === undefined ? {} : { value }),
      },
    ];
  });
}

/** What a link points at as people write it: `#123` for a work item, `!45` for a pull request. */
function relationTarget(relation: typeof Relation.Type): string | null {
  const pullRequest = pullRequestNumberOf(relation);
  if (pullRequest !== null) return `!${pullRequest}`;
  if (relation.rel === "AttachedFile") {
    return typeof relation.attributes?.name === "string" ? trimmed(relation.attributes.name) : null;
  }
  const workItem = /\/workItems\/([1-9]\d{0,9})$/i.exec(relation.url);
  return workItem === null ? null : `#${workItem[1]}`;
}

function relationLabel(relation: typeof Relation.Type): string {
  if (pullRequestNumberOf(relation) !== null) return "Pull request";
  if (relation.rel === "AttachedFile") return "Attachment";
  const name = relation.attributes?.name;
  return (typeof name === "string" ? trimmed(name) : null) ?? "Link";
}

/** The links one revision added and removed, those that point somewhere a reader can name. */
function linkChanges(
  relations: (typeof Update.Type)["relations"],
): ReadonlyArray<IssueEventChange> {
  const read = (entries: ReadonlyArray<unknown> | null | undefined, end: "value" | "previous") =>
    (entries ?? []).flatMap((entry): IssueEventChange[] => {
      const relation = decodeRelationEntry(entry);
      if (Exit.isFailure(relation)) return [];
      const target = relationTarget(relation.value);
      return target === null
        ? []
        : [{ field: relationLabel(relation.value), [end]: target, link: true }];
    });
  return [...read(relations?.added, "value"), ...read(relations?.removed, "previous")];
}

const decodeUpdatesPage = decodeJsonResult(
  Schema.Struct({ value: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))) }),
);
const decodeUpdateEntry = Schema.decodeUnknownExit(Update);
const decodeIdentityValue = Schema.decodeUnknownExit(IdentityValue);

export function identityLogin(value: unknown): string | null {
  const decoded = decodeIdentityValue(value);
  return Exit.isSuccess(decoded) ? (toActor(decoded.value)?.login ?? null) : null;
}

/**
 * The timeline, read out of each revision's field changes, with how many updates the page held.
 * `revisedDate` is when a revision was superseded, `9999-01-01` on the newest, so an event is
 * dated by the revision's changed date where Azure states one. An update that only adds or
 * removes a link carries no fields, and its `revisedDate` is when that happened.
 */
export function decodeUpdatesJson(
  raw: string,
  closed: ClosedStates,
): Result.Result<
  { readonly events: ReadonlyArray<IssueEvent>; readonly count: number },
  DecodeFailure
> {
  return Result.map(decodeUpdatesPage(raw), (page) => ({
    count: (page.value ?? []).length,
    events: (page.value ?? []).flatMap((entry) => {
      const update = decodeUpdateEntry(entry);
      if (Exit.isFailure(update)) return [];
      const { id, revisedBy, revisedDate } = update.value;
      const fields = update.value.fields ?? {};
      const changedDate = fields["System.ChangedDate"]?.newValue;
      let actor = toActor(revisedBy);
      let at = typeof changedDate === "string" ? changedDate : revisedDate;
      const events: IssueEvent[] = [];
      const add = (
        kind: IssueEvent["kind"],
        detail: string | null,
        more: Pick<IssueEvent, "previous" | "changes"> = {},
      ) =>
        events.push({
          id: `update-${id}-${events.length}`,
          kind,
          actor,
          createdAt: at,
          detail,
          ...more,
        });
      const addEdited = (changes: ReadonlyArray<IssueEventChange>) => {
        if (changes.length > 0) add("edited", null, { changes });
      };
      if (id === 1) {
        // The first revision sets every field at once; it reads as the item being created, by
        // whoever created it, with the state it started in and the links it was made with.
        const createdDate = fields["System.CreatedDate"]?.newValue;
        if (typeof createdDate === "string") at = createdDate;
        const creator = decodeIdentityValue(fields["System.CreatedBy"]?.newValue);
        actor = (Exit.isSuccess(creator) ? toActor(creator.value) : null) ?? actor;
        const state = fields["System.State"]?.newValue;
        add("created", typeof state === "string" ? trimmed(state) : null);
        addEdited(linkChanges(update.value.relations));
        return events;
      }
      const state = fields["System.State"];
      if (typeof state?.oldValue === "string" && typeof state.newValue === "string") {
        const was = toIssueState(state.oldValue, closed);
        const now = toIssueState(state.newValue, closed);
        add(
          was.category === now.category
            ? "state-changed"
            : now.category === "closed"
              ? "closed"
              : "reopened",
          now.name,
          { previous: was.name },
        );
      }
      const title = fields["System.Title"];
      if (typeof title?.oldValue === "string" && typeof title.newValue === "string") {
        add("renamed", trimmed(title.newValue));
      }
      const tags = fields["System.Tags"];
      if (tags !== undefined) {
        const before = toLabels(typeof tags.oldValue === "string" ? tags.oldValue : null);
        const after = toLabels(typeof tags.newValue === "string" ? tags.newValue : null);
        for (const tag of before)
          if (!after.some((label) => label.name === tag.name)) add("unlabeled", tag.name);
        for (const tag of after)
          if (!before.some((label) => label.name === tag.name)) add("labeled", tag.name);
      }
      const assigned = fields["System.AssignedTo"];
      if (assigned !== undefined) {
        const before = identityLogin(assigned.oldValue);
        const after = identityLogin(assigned.newValue);
        if (before !== after) {
          if (before !== null) add("unassigned", before);
          if (after !== null) add("assigned", after);
        }
      }
      addEdited([...fieldChanges(fields), ...linkChanges(update.value.relations)]);
      return events;
    }),
  }));
}

/** A relation that links a pull request, as Azure spells it: `vstfs:///Git/PullRequestId/{project}/{repo}/{id}`. */
export function pullRequestNumberOf(relation: typeof Relation.Type): number | null {
  if (relation.rel !== "ArtifactLink") return null;
  const match = /^vstfs:\/\/\/Git\/PullRequestId\/(.+)$/.exec(relation.url);
  if (match === null) return null;
  const number = decodeURIComponent(match[1]!).split("/").at(-1) ?? "";
  return /^[1-9]\d{0,9}$/.test(number) ? Number(number) : null;
}

/**
 * The files attached to a work item, linked by the spelling its inline images use, so a picture
 * among them renders through the same server read.
 */
export function attachmentsOf(
  relations: ReadonlyArray<typeof Relation.Type>,
): ReadonlyArray<IssueAttachment> {
  return relations.flatMap((relation) => {
    if (relation.rel !== "AttachedFile") return [];
    const url = URL.parse(relation.url);
    const name = trimmed(
      typeof relation.attributes?.name === "string" ? relation.attributes.name : null,
    );
    if (url === null || url.protocol !== "https:" || name === null) return [];
    url.search = "";
    url.searchParams.set("fileName", name);
    const size = wholeNumber(relation.attributes?.resourceSize, Number.MAX_SAFE_INTEGER);
    return [{ name, url: url.href, ...(size === null ? {} : { size }) }];
  });
}

/** The id of the work item a relation list names as this one's parent, if any. */
export function parentIdOf(relations: ReadonlyArray<typeof Relation.Type>): number | null {
  for (const relation of relations) {
    if (relation.rel !== "System.LinkTypes.Hierarchy-Reverse") continue;
    const match = /\/workItems\/([1-9]\d{0,9})$/i.exec(relation.url);
    if (match !== null) return Number(match[1]);
  }
  return null;
}

/**
 * A work item's text cut to `limit` characters, so a page of children stays small. A cut that
 * lands inside a tag goes back to before the tag, so no half-written element reaches the page.
 */
export function truncatedText(
  text: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  let cut = text.slice(0, limit);
  const open = cut.lastIndexOf("<");
  if (open > cut.lastIndexOf(">")) cut = cut.slice(0, open);
  return { text: `${cut.trimEnd()}…`, truncated: true };
}
