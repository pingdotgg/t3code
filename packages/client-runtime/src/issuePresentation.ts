import {
  issueTrackerScopeKey,
  type IssueActor,
  type IssueDetail,
  type IssueEvent,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Plane's login is an opaque member id. Keep it for selection and show the name first. */
export function issueAssigneeForDisplay(actor: IssueActor, tracker: string) {
  return tracker === "plane" && actor.name
    ? { ...actor, login: actor.name, name: actor.login }
    : actor;
}

export function issueAssigneeOption(actor: IssueActor, tracker: string) {
  const { login, name } = issueAssigneeForDisplay(actor, tracker);
  return { title: login, ...(name ? { subtitle: name } : {}) };
}

type IssueKeyFields = Pick<IssueDetail, "scope" | "displayKey">;

/** A team key already includes its scope, while an issue number needs its repository. */
export function issueKeyIncludesScope({ scope, displayKey }: IssueKeyFields) {
  return displayKey.startsWith(`${issueTrackerScopeKey(scope)}-`);
}

export function issueDisplayKey(issue: IssueKeyFields) {
  return issueKeyIncludesScope(issue) ? issue.displayKey : `${issue.scope} ${issue.displayKey}`;
}

/** Keep choices short, but qualify keys like WEB-14 when they can span workspaces. */
export function issueChoiceLabels(issues: ReadonlyArray<ThreadIssueLink>) {
  const sameScope = issues.every((issue) => issue.scope === issues[0]?.scope);
  return issues.map(({ scope, displayKey, title }) => {
    const key =
      sameScope || displayKey.startsWith(`${scope}-`) ? displayKey : `${scope} ${displayKey}`;
    return `${key} · ${title}`;
  });
}

/** "completed" → "Completed"; a reason the tracker spells with a dash reads as words. */
function issueCloseReasonLabel(reason: string): string {
  const words = reason.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function issueEventSentence(event: IssueEvent, resolve: M = mSource): string {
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
  }
}

/**
 * What the viewer may do to an issue here: the client's write scope, the issue being inside a
 * project's scope, what the tracker can do at all, and what it grants this account.
 */
export function issueWriteAccess(detail: IssueDetail, canWrite: boolean, resolve: M = mSource) {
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
