/**
 * Turns what changed on one Jira issue into ordered events. Pure: the poller reads the issue, its
 * change history and comments since a cursor, and `detectEvents` decides what each change means.
 * Whether an event starts, steers or stops work is the session's call; this module only decides
 * what happened and who did it.
 */
import type { JiraAgentSessionState, JiraAgentStartedBy } from "@t3tools/contracts";
import {
  mentionsAccount,
  userId,
  type JiraAgentComment,
  type JiraHistory,
  type JiraUser,
} from "@t3tools/issue-tracker-jira/server/JiraApi";

import type { IssueCursor } from "./JiraAgentStore.ts";

export interface IngressActor {
  /** Account id (Cloud) or username (Data Center); "" when Jira named nobody. */
  readonly id: string;
  readonly displayName: string | null;
}

interface EventBase {
  readonly actor: IngressActor;
  /** The change's timestamp as Jira wrote it. */
  readonly at: string;
}

export type CommentKind = "command" | "stop" | "mention" | "plain";

export type IssueEvent =
  | (EventBase & { readonly kind: "assigned"; readonly historyId: string })
  | (EventBase & { readonly kind: "unassigned"; readonly historyId: string })
  | (EventBase & {
      readonly kind: "label-added";
      readonly historyId: string;
      readonly label: string;
    })
  | (EventBase & {
      readonly kind: "label-removed";
      readonly historyId: string;
      readonly label: string;
      /** A j4 family label is still on the issue (now), so removing this one stops nothing. */
      readonly familyRemains: boolean;
    })
  | (EventBase & {
      readonly kind: "comment";
      readonly commentKind: CommentKind;
      readonly commentId: string;
      /** The comment as plain text, untouched. */
      readonly text: string;
      /** For a command, the text after `/j4`; otherwise the same as `text`. */
      readonly instruction: string;
      /** The session was working or awaiting input when this was read; a plain comment only counts then. */
      readonly forActiveSession: boolean;
    });

export interface IngressAccount {
  readonly botOnly: boolean;
  /** The Jira user the agent is: `accountId` on Cloud, `name` on Data Center. */
  readonly jiraUser: Pick<JiraUser, "accountId" | "name">;
}

export interface DetectInput {
  readonly account: IngressAccount;
  /** The issue as it is now. */
  readonly issue: {
    readonly labels: ReadonlyArray<string>;
    readonly assignee: JiraUser | null;
  };
  /** Change history entries after the cursor, oldest first. */
  readonly histories: ReadonlyArray<JiraHistory>;
  /** The newest history id the issue has, whether or not it is in `histories`. */
  readonly latestHistoryId: string | null;
  /** Comments after the cursor, oldest first. */
  readonly comments: ReadonlyArray<JiraAgentComment>;
  /** Of those comments' ids, the ones the agent posted. */
  readonly ownCommentIds: ReadonlySet<string>;
  /** Null on first sighting: nothing was seen before, `seededAt` is where reading started. */
  readonly cursor: IssueCursor | null;
  readonly seededAt: number;
  readonly session: {
    readonly state: JiraAgentSessionState;
    readonly startedBy: JiraAgentStartedBy;
  } | null;
}

export interface DetectResult {
  readonly events: ReadonlyArray<IssueEvent>;
  readonly cursor: IssueCursor;
}

const FAMILY_LABEL = /^j4(?::chat|:pipeline\/.+)?$/iu;
const COMMAND = /^\s*\/j4(?![\p{L}\p{N}_])(.*)$/isu;
const STOP = /^\s*stop\s*[.!]?\s*$/iu;

/** `j4`, `j4:chat` and `j4:pipeline/<name>`, ignoring case. */
export const isFamilyLabel = (label: string): boolean => FAMILY_LABEL.test(label.trim());

const actorOf = (user: JiraUser | null | undefined): IngressActor => ({
  id: user === null || user === undefined ? "" : userId(user),
  displayName: user?.displayName ?? null,
});

const sameUser = (value: string | null | undefined, user: IngressAccount["jiraUser"]): boolean => {
  if (value === null || value === undefined || value === "") return false;
  if (user.accountId !== undefined && value === user.accountId) return true;
  return user.name !== undefined && value.toLowerCase() === user.name.toLowerCase();
};

/** Jira ids are numeric strings that only grow; compare as numbers where they are. */
const idAfter = (id: string, cursor: string | null): boolean => {
  if (cursor === null) return true;
  const a = Number(id);
  const b = Number(cursor);
  return Number.isNaN(a) || Number.isNaN(b) ? id !== cursor : a > b;
};

// A history item decoded without `toString` inherits Object's function, so check the type.
const labelsOf = (text: unknown): ReadonlyArray<string> =>
  typeof text === "string" ? text.split(/\s+/u).filter((label) => label !== "") : [];

const timeOf = (at: string): number => {
  const time = Date.parse(at);
  return Number.isNaN(time) ? 0 : time;
};

/** A comment edited after it was written (`updated` differs from `created`) is ignored. */
const wasEdited = (comment: JiraAgentComment): boolean =>
  comment.updated !== comment.created && timeOf(comment.updated) !== timeOf(comment.created);

function commentKindOf(
  comment: JiraAgentComment,
  account: IngressAccount,
): { readonly kind: CommentKind; readonly instruction: string } {
  const command = COMMAND.exec(comment.text);
  if (command !== null) {
    const instruction = (command[1] ?? "").trim();
    return STOP.test(instruction)
      ? { kind: "stop", instruction }
      : { kind: "command", instruction };
  }
  if (account.botOnly && mentionsAccount(comment.body, account.jiraUser)) {
    return { kind: "mention", instruction: comment.text.trim() };
  }
  return { kind: "plain", instruction: comment.text.trim() };
}

export function detectEvents(input: DetectInput): DetectResult {
  const { account } = input;
  const cursor = input.cursor;
  const familyRemains = input.issue.labels.some(isFamilyLabel);
  const ordered: Array<{
    readonly event: IssueEvent;
    readonly time: number;
    readonly rank: number;
  }> = [];
  let lastHistoryId = cursor?.lastHistoryId ?? null;

  for (const history of input.histories) {
    if (!idAfter(history.id, cursor?.lastHistoryId ?? null)) continue;
    if (idAfter(history.id, lastHistoryId)) lastHistoryId = history.id;
    const base = { actor: actorOf(history.author), at: history.created };
    const time = timeOf(history.created);
    for (const item of history.items) {
      const field = (item.fieldId ?? item.field).toLowerCase();
      if (field === "assignee" && account.botOnly) {
        const to = sameUser(item.to, account.jiraUser);
        const from = sameUser(item.from, account.jiraUser);
        if (to && !from) {
          ordered.push({
            event: { kind: "assigned", historyId: history.id, ...base },
            time,
            rank: 0,
          });
        } else if (from && !to) {
          ordered.push({
            event: { kind: "unassigned", historyId: history.id, ...base },
            time,
            rank: 0,
          });
        }
      } else if (field === "labels") {
        const before = new Set(labelsOf(item.fromString).map((label) => label.toLowerCase()));
        const after = new Set(labelsOf(item.toString).map((label) => label.toLowerCase()));
        for (const label of labelsOf(item.toString)) {
          if (!before.has(label.toLowerCase()) && isFamilyLabel(label)) {
            ordered.push({
              event: { kind: "label-added", historyId: history.id, label, ...base },
              time,
              rank: 0,
            });
          }
        }
        for (const label of labelsOf(item.fromString)) {
          if (!after.has(label.toLowerCase()) && isFamilyLabel(label)) {
            ordered.push({
              event: {
                kind: "label-removed",
                historyId: history.id,
                label,
                familyRemains,
                ...base,
              },
              time,
              rank: 0,
            });
          }
        }
      }
    }
  }
  if (input.latestHistoryId !== null && idAfter(input.latestHistoryId, lastHistoryId)) {
    lastHistoryId = input.latestHistoryId;
  }

  let lastCommentId = cursor?.lastCommentId ?? null;
  let lastCommentCreated = cursor?.lastCommentCreated ?? null;
  const active =
    input.session !== null &&
    (input.session.state === "working" || input.session.state === "awaiting-input");
  for (const comment of input.comments) {
    if (!idAfter(comment.id, cursor?.lastCommentId ?? null)) continue;
    if (idAfter(comment.id, lastCommentId)) {
      lastCommentId = comment.id;
      lastCommentCreated = comment.created;
    }
    // Own comments are known by stored id only; the author says nothing on a shared account.
    if (input.ownCommentIds.has(comment.id) || wasEdited(comment)) continue;
    const { kind, instruction } = commentKindOf(comment, account);
    ordered.push({
      event: {
        kind: "comment",
        commentKind: kind,
        commentId: comment.id,
        text: comment.text,
        instruction,
        forActiveSession: active,
        actor: actorOf(comment.author),
        at: comment.created,
      },
      time: timeOf(comment.created),
      rank: 1,
    });
  }

  ordered.sort((a, b) => a.time - b.time || a.rank - b.rank);
  return {
    events: ordered.map((entry) => entry.event),
    cursor: {
      lastHistoryId,
      lastCommentId,
      lastCommentCreated,
      seededAt: cursor?.seededAt ?? input.seededAt,
    },
  };
}
