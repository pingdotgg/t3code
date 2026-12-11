import { mFallback, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { formatConjunctionList } from "./listFormat.ts";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReaction,
  PullRequestReactionContent,
} from "@t3tools/contracts";

export function canReactPullRequestComment(
  detail: {
    readonly provider: PullRequestDetail["provider"];
    readonly capabilities: Pick<PullRequestDetail["capabilities"], "reactions">;
  },
  comment: Pick<PullRequestComment, "kind">,
): boolean {
  // GitLab reviews are approvals and reviewer states, not notes, so there is nothing to react to.
  return (
    detail.capabilities.reactions === true &&
    !((detail.provider === "gitcafe" || detail.provider === "gitlab") && comment.kind === "review")
  );
}

export const PULL_REQUEST_REACTION_ORDER: ReadonlyArray<PullRequestReactionContent> = [
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
];

const REACTION_EMOJI: Record<PullRequestReactionContent, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};

const REACTION_NAME: Record<PullRequestReactionContent, string | Msg> = {
  "thumbs-up": msg({ context: "reaction emoji name" })`thumbs up`,
  "thumbs-down": msg({ context: "reaction emoji name" })`thumbs down`,
  laugh: msg({ context: "reaction emoji name" })`laugh`,
  hooray: msg({ context: "reaction emoji name" })`hooray`,
  confused: msg({ context: "reaction emoji name" })`confused`,
  heart: msg({ context: "reaction emoji name" })`heart`,
  rocket: msg({ context: "reaction emoji name" })`rocket`,
  eyes: msg({ context: "reaction emoji name" })`eyes`,
};

export function pullRequestReactionEmoji(content: PullRequestReactionContent): string {
  return REACTION_EMOJI[content];
}

export function pullRequestReactionName(
  content: PullRequestReactionContent,
  resolve: M = mFallback,
): string {
  return resolve(REACTION_NAME[content]);
}

const NAMED_ACTOR_LIMIT = 3;

function countRemainder(count: number, named: boolean, resolve: M): string {
  return named
    ? resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} other`,
            other: part`${{ count }} others`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} person`,
            other: part`${{ count }} people`,
          },
        )}`,
      );
}

function reactedWith(content: PullRequestReactionContent, names: string, resolve: M): string {
  switch (content) {
    case "thumbs-up":
      return resolve(msg`${{ names }} reacted with thumbs up emoji`);
    case "thumbs-down":
      return resolve(msg`${{ names }} reacted with thumbs down emoji`);
    case "laugh":
      return resolve(msg`${{ names }} reacted with laugh emoji`);
    case "hooray":
      return resolve(msg`${{ names }} reacted with hooray emoji`);
    case "confused":
      return resolve(msg`${{ names }} reacted with confused emoji`);
    case "heart":
      return resolve(msg`${{ names }} reacted with heart emoji`);
    case "rocket":
      return resolve(msg`${{ names }} reacted with rocket emoji`);
    case "eyes":
      return resolve(msg`${{ names }} reacted with eyes emoji`);
  }
}

/** Hosts omit the viewer from actors; add You only if count has room, since viewer login is unavailable. */
export function pullRequestReactionTooltip(
  reaction: PullRequestReaction,
  resolve: M = mFallback,
  locale = "en",
): string {
  const viewerHasRoom = reaction.actors.length < reaction.count;
  const names =
    reaction.viewerHasReacted && viewerHasRoom
      ? [
          resolve(msg({ context: "the viewer, in a list of people who reacted" })`You`),
          ...reaction.actors,
        ]
      : [...reaction.actors];
  const shown = names.slice(0, Math.min(NAMED_ACTOR_LIMIT, reaction.count));
  const others = Math.max(0, reaction.count - shown.length);
  const parts = [
    ...shown,
    ...(others > 0 ? [countRemainder(others, shown.length > 0, resolve)] : []),
  ];
  return reactedWith(reaction.content, formatConjunctionList(parts, locale, resolve), resolve);
}

/** Changes whenever the host reports different reactions, so pending overlays can reset. */
export function pullRequestReactionsSignature(
  reactions: ReadonlyArray<PullRequestReaction>,
): string {
  return reactions
    .map((reaction) => `${reaction.content}:${reaction.count}:${reaction.viewerHasReacted ? 1 : 0}`)
    .join(" ");
}

/** One toggle awaiting the host. Its identity tells it apart from a later toggle of the same reaction. */
export interface PendingPullRequestReaction {
  readonly reacted: boolean;
  /** The host saved it, so the next reactions it reports already account for it. */
  readonly saved?: boolean;
}

/** The toggles still worth showing once the host reports new reactions. */
export function retainPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>,
): ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction> {
  const reacted = new Set(
    reactions.filter((reaction) => reaction.viewerHasReacted).map((reaction) => reaction.content),
  );
  return new Map(
    [...pending].filter(
      ([content, entry]) => !entry.saved && reacted.has(content) !== entry.reacted,
    ),
  );
}

export function applyPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>,
): ReadonlyArray<PullRequestReaction> {
  if (pending.size === 0) return reactions;
  const byContent = new Map(reactions.map((reaction) => [reaction.content, reaction] as const));
  for (const [content, { reacted }] of pending) {
    const current = byContent.get(content);
    if (current === undefined) {
      if (reacted) {
        byContent.set(content, { content, count: 1, actors: [], viewerHasReacted: true });
      }
      continue;
    }
    if (current.viewerHasReacted === reacted) continue;
    const count = current.count + (reacted ? 1 : -1);
    if (count <= 0) byContent.delete(content);
    else byContent.set(content, { ...current, count, viewerHasReacted: reacted });
  }
  return PULL_REQUEST_REACTION_ORDER.flatMap((content) => byContent.get(content) ?? []);
}
