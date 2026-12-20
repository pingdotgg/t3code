import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { formatConjunctionList } from "./listFormat.ts";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReaction,
  PullRequestReactionContent,
} from "@t3tools/contracts";

export function canReactPullRequestComment(
  detail: Pick<PullRequestDetail, "provider" | "capabilities">,
  comment: Pick<PullRequestComment, "kind">,
): boolean {
  if (detail.capabilities.reactions !== true) return false;
  if (comment.kind !== "review") return true;
  return detail.provider !== "gitcafe" && detail.provider !== "gitlab";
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

const REACTION_NAME: Record<PullRequestReactionContent, string> = {
  "thumbs-up": msg("thumbs up", { $context: "reaction emoji name" }),
  "thumbs-down": msg("thumbs down", { $context: "reaction emoji name" }),
  laugh: msg("laugh", { $context: "reaction emoji name" }),
  hooray: msg("hooray", { $context: "reaction emoji name" }),
  confused: msg("confused", { $context: "reaction emoji name" }),
  heart: msg("heart", { $context: "reaction emoji name" }),
  rocket: msg("rocket", { $context: "reaction emoji name" }),
  eyes: msg("eyes", { $context: "reaction emoji name" }),
};

export function pullRequestReactionEmoji(content: PullRequestReactionContent): string {
  return REACTION_EMOJI[content];
}

export function pullRequestReactionName(
  content: PullRequestReactionContent,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(REACTION_NAME[content]);
}

const NAMED_ACTOR_LIMIT = 3;

function countRemainder(count: number, named: boolean, resolve: MFunctionType): string {
  return named
    ? resolve(msg("{count, plural, one {{count} other} other {{count} others}}", { count }))
    : resolve(msg("{count, plural, one {{count} person} other {{count} people}}", { count }));
}

function reactedWith(
  content: PullRequestReactionContent,
  names: string,
  resolve: MFunctionType,
): string {
  switch (content) {
    case "thumbs-up":
      return resolve(msg("{names} reacted with thumbs up emoji", { names }));
    case "thumbs-down":
      return resolve(msg("{names} reacted with thumbs down emoji", { names }));
    case "laugh":
      return resolve(msg("{names} reacted with laugh emoji", { names }));
    case "hooray":
      return resolve(msg("{names} reacted with hooray emoji", { names }));
    case "confused":
      return resolve(msg("{names} reacted with confused emoji", { names }));
    case "heart":
      return resolve(msg("{names} reacted with heart emoji", { names }));
    case "rocket":
      return resolve(msg("{names} reacted with rocket emoji", { names }));
    case "eyes":
      return resolve(msg("{names} reacted with eyes emoji", { names }));
  }
}

/** Hosts omit the viewer from actors; add You only if count has room, since viewer login is unavailable. */
export function pullRequestReactionTooltip(
  reaction: PullRequestReaction,
  resolve: MFunctionType = mFallback,
  locale = "en",
): string {
  const viewerHasRoom = reaction.actors.length < reaction.count;
  const names =
    reaction.viewerHasReacted && viewerHasRoom
      ? [
          resolve(msg("You", { $context: "the viewer, in a list of people who reacted" })),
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

/** Its identity tells a request apart from a later toggle of the same reaction. */
interface PendingPullRequestReaction {
  readonly reacted: boolean;
  readonly saved?: boolean;
  /** A rapid undo can already match the snapshot from before it was sent. */
  readonly before?: ReadonlyArray<PullRequestReaction>;
}

type PendingReactions = ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>;

export const EMPTY_PENDING_REACTIONS: PendingReactions = new Map();

export async function togglePullRequestReaction(
  content: PullRequestReactionContent,
  reacted: boolean,
  reactions: ReadonlyArray<PullRequestReaction>,
  onReact: (content: PullRequestReactionContent, reacted: boolean) => Promise<boolean>,
  setPending: (update: (current: PendingReactions) => PendingReactions) => void,
) {
  const entry = { reacted, before: reactions };
  setPending((current) => new Map(current).set(content, entry));
  const saved = await onReact(content, reacted);
  setPending((current) => {
    if (current.get(content) !== entry) return current;
    const next = new Map(current);
    if (saved) next.set(content, { ...entry, saved });
    else next.delete(content);
    return next;
  });
  return saved;
}

/** The matching host report and the save can arrive in either order. */
export function retainPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: PendingReactions,
): PendingReactions {
  if (pending.size === 0) return pending;
  const reacted = new Set(
    reactions.filter((reaction) => reaction.viewerHasReacted).map((reaction) => reaction.content),
  );
  return new Map(
    [...pending].filter(
      ([content, entry]) =>
        !entry.saved || entry.before === reactions || reacted.has(content) !== entry.reacted,
    ),
  );
}

export function applyPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: PendingReactions,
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
