import type {
  LanGroupConnectionState,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupSnapshot,
  LanGroupStreamItem,
} from "@t3tools/contracts";

/**
 * A group as a screen sees it: the last snapshot with every later event applied. Pure, so the
 * three clients and the tests share it. Owned by the contract.
 */
export interface LanGroupViewState {
  readonly snapshot: LanGroupSnapshot | null;
  readonly connection: LanGroupConnectionState;
  /** This member was removed from the group. */
  readonly removed: boolean;
}

export const EMPTY_LAN_GROUP_VIEW: LanGroupViewState = {
  snapshot: null,
  connection: "reconnecting",
  removed: false,
};

const upsertBy = <T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): T[] => {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) return [...items, next];
  const copy = [...items];
  copy[index] = next;
  return copy;
};

const bySeq = (a: LanGroupMessage, b: LanGroupMessage) => a.seq - b.seq;

export function applyLanGroupStreamItem(
  state: LanGroupViewState,
  item: LanGroupStreamItem,
): LanGroupViewState {
  if (item.type === "snapshot") return { ...state, snapshot: item.snapshot, removed: false };
  if (item.type === "connection") return { ...state, connection: item.state };
  const snapshot = state.snapshot;
  if (snapshot === null) return state;
  const { seq, event } = item.envelope;
  // A replayed event the snapshot already has.
  if (seq <= snapshot.lastSeq) return state;
  const next = { ...snapshot, lastSeq: seq };
  switch (event.type) {
    case "group.updated":
      return { ...state, snapshot: { ...next, group: event.group } };
    case "member.upserted":
      return { ...state, snapshot: { ...next, members: upsertBy(next.members, event.member) } };
    case "member.removed":
      return {
        ...state,
        snapshot: {
          ...next,
          members: next.members.filter((member) => member.id !== event.memberId),
        },
      };
    case "message.upserted":
      return {
        ...state,
        snapshot: { ...next, messages: upsertBy(next.messages, event.message).toSorted(bySeq) },
      };
    case "task.upserted":
      return { ...state, snapshot: { ...next, tasks: upsertBy(next.tasks, event.task) } };
    case "draft.upserted":
      return { ...state, snapshot: { ...next, drafts: upsertBy(next.drafts, event.draft) } };
    case "read.updated":
      return { ...state, snapshot: { ...next, readSeq: Math.max(next.readSeq, event.readSeq) } };
    case "you.removed":
      return { ...state, snapshot: next, removed: true };
    case "job-request.upserted": {
      const requests = next.jobRequests ?? [];
      const sameRequest = (request: (typeof requests)[number]) =>
        request.jobId === event.request.jobId && request.requestId === event.request.requestId;
      return {
        ...state,
        snapshot: {
          ...next,
          jobRequests: requests.some(sameRequest)
            ? requests.map((request) => (sameRequest(request) ? event.request : request))
            : [...requests, event.request],
        },
      };
    }
    case "task-change.upserted":
      return {
        ...state,
        snapshot: { ...next, taskChanges: upsertBy(next.taskChanges ?? [], event.proposal) },
      };
    case "job.offered":
    case "job.withdrawn":
    case "job.answered":
    case "job.message":
    case "resync.required":
      // Jobs are for the machine running the AI; a resync is the client's to handle.
      return { ...state, snapshot: next };
  }
}

export function mentionsMember(message: LanGroupMessage, memberId: LanGroupMemberId): boolean {
  return message.mentions.some(
    (mention) => mention.type === "member" && mention.memberId === memberId,
  );
}

/** Messages after my read position that others wrote, and those that @ me. */
export function unreadCounts(snapshot: LanGroupSnapshot): { unread: number; mentions: number } {
  let unread = 0;
  let mentions = 0;
  for (const message of snapshot.messages) {
    if (message.seq <= snapshot.readSeq) continue;
    if (message.author.type === "member" && message.author.memberId === snapshot.me) continue;
    unread += 1;
    if (mentionsMember(message, snapshot.me)) mentions += 1;
  }
  return { unread, mentions };
}
