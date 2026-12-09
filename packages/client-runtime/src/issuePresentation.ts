import type { IssueDetail, IssueEvent, IssueEventChange } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** "completed" → "Completed"; a reason the tracker spells with a dash reads as words. */
function issueCloseReasonLabel(reason: string): string {
  const words = reason.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const STATE_KINDS: ReadonlySet<IssueEvent["kind"]> = new Set([
  "closed",
  "reopened",
  "state-changed",
]);

export interface IssueEventSentenceOptions {
  /** Past this many targets of one kind of link, the rest read as "+N more". */
  readonly maxLinks?: number;
}

/**
 * An `edited` event as one clause: the fields that moved from one value to another first, under
 * a single "updated", then what was set, cleared, edited or linked. Links of one kind share a
 * clause, every target listed after one "linked child".
 */
function issueChangesSentence(
  changes: ReadonlyArray<IssueEventChange>,
  resolve: M,
  { maxLinks = Number.POSITIVE_INFINITY }: IssueEventSentenceOptions,
): string {
  const links = new Map<string, { added: boolean; field: string; targets: string[] }>();
  for (const change of changes) {
    const target = change.value ?? change.previous;
    if (!change.link || target === undefined) continue;
    const added = change.value !== undefined;
    const key = `${added ? "+" : "-"}${change.field.toLowerCase()}`;
    const group = links.get(key) ?? { added, field: change.field.toLowerCase(), targets: [] };
    if (!group.targets.includes(target)) group.targets.push(target);
    links.set(key, group);
  }
  const linkClauses = [...links.values()].map(({ added, field, targets }) => {
    const shown = targets.slice(0, maxLinks).join(", ");
    const hidden = targets.length - Math.min(targets.length, maxLinks);
    const list =
      hidden > 0 ? resolve(msg`${{ shown }} +${{ hidden: String(hidden) }} more`) : shown;
    return added
      ? resolve(msg`linked ${{ field }} ${{ target: list }}`)
      : resolve(msg`unlinked ${{ field }} ${{ target: list }}`);
  });
  const moved = changes.flatMap((change) =>
    !change.link && change.previous !== undefined && change.value !== undefined
      ? [`${change.field} ${change.previous} → ${change.value}`]
      : [],
  );
  const rest = changes.flatMap((change) => {
    const { field, previous, value } = change;
    if (change.link) return [];
    if (previous !== undefined && value !== undefined) return [];
    if (value !== undefined) return [resolve(msg`set ${{ field }} to ${{ value }}`)];
    if (previous !== undefined) return [resolve(msg`cleared ${{ field }}`)];
    return [resolve(msg`edited the ${{ field: field.toLowerCase() }}`)];
  });
  return [
    ...(moved.length === 0 ? [] : [resolve(msg`updated ${{ changes: moved.join(", ") }}`)]),
    ...rest,
    ...linkClauses,
  ].join(", ");
}

export function issueEventSentence(
  event: IssueEvent,
  resolve: M = mFallback,
  options: IssueEventSentenceOptions = {},
): string {
  // A tracker that says which state a change left gets both ends shown, whichever way it went.
  if (event.previous !== undefined && event.detail !== null && STATE_KINDS.has(event.kind)) {
    return resolve(msg`State: ${{ from: event.previous }} → ${{ to: event.detail }}`);
  }
  switch (event.kind) {
    case "closed":
      return event.detail
        ? resolve(
            msg`closed this as ${{ reason: issueCloseReasonLabel(event.detail).toLowerCase() }}`,
          )
        : resolve(msg("closed this"));
    case "reopened":
      return resolve(msg("reopened this"));
    case "labeled":
      return event.detail
        ? resolve(msg`added the ${{ label: event.detail }} label`)
        : resolve(msg("added a label"));
    case "unlabeled":
      return event.detail
        ? resolve(msg`removed the ${{ label: event.detail }} label`)
        : resolve(msg("removed a label"));
    case "assigned":
      return event.detail
        ? resolve(msg`assigned ${{ person: event.detail }}`)
        : resolve(msg("assigned someone"));
    case "unassigned":
      return event.detail
        ? resolve(msg`unassigned ${{ person: event.detail }}`)
        : resolve(msg("unassigned someone"));
    case "renamed":
      return event.detail
        ? resolve(msg`renamed this to “${{ title: event.detail }}”`)
        : resolve(msg("renamed this"));
    case "referenced":
      return event.detail
        ? resolve(msg`referenced this from ${{ source: event.detail }}`)
        : resolve(msg("referenced this"));
    case "state-changed":
      return event.detail
        ? resolve(msg`moved this to ${{ state: event.detail }}`)
        : resolve(msg("changed the state"));
    case "created":
      return event.detail
        ? resolve(msg`created this in ${{ state: event.detail }}`)
        : resolve(msg("created this"));
    case "edited":
      return event.changes !== undefined && event.changes.length > 0
        ? issueChangesSentence(event.changes, resolve, options)
        : resolve(msg("edited this"));
  }
}

/**
 * What the viewer may do to an issue here: the client's write scope, the issue being inside a
 * project's scope, what the tracker can do at all, and what it grants this account.
 */
export function issueWriteAccess(detail: IssueDetail, canWrite: boolean, resolve: M = mFallback) {
  const blocked = !canWrite
    ? resolve(msg("Writing to this tracker needs the source-control write scope."))
    : !detail.writable
      ? resolve(msg("This issue is outside every project's own scope, so it is read-only here."))
      : null;
  const may = (capability: boolean, permission: boolean) =>
    blocked === null && capability && permission;
  return {
    blocked,
    comment: may(detail.capabilities.comment, detail.viewerPermissions.comment),
    edit: may(detail.capabilities.edit, detail.viewerPermissions.edit),
    labels: may(detail.capabilities.labels, detail.viewerPermissions.labels),
    assignees: may(detail.capabilities.assignees, detail.viewerPermissions.assignees),
    react: blocked === null && detail.capabilities.reactions,
    /** The states the issue can move to; empty when the viewer may not move it. */
    states: may(true, detail.viewerPermissions.setState)
      ? detail.states.filter((state) => state.name !== detail.state.name)
      : [],
  };
}
