import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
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
  return (
    detail.capabilities.reactions === true &&
    !(detail.provider === "gitcafe" && comment.kind === "review")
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
  resolve: M = mSource,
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
  resolve: M = mSource,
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

/** Its identity tells a request apart from a later toggle of the same reaction. */
interface PendingPullRequestReaction {
  readonly reacted: boolean;
  readonly saved?: boolean;
  /** A rapid undo can already match the snapshot from before it was sent. */
  readonly before?: ReadonlyArray<PullRequestReaction>;
}

type PendingReactions = ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>;

export const EMPTY_PENDING_REACTIONS: PendingReactions = new Map();

export type PullRequestReactionResult =
  | boolean
  | { readonly saved: boolean; readonly synced?: Promise<boolean> | undefined };

export async function togglePullRequestReaction(
  content: PullRequestReactionContent,
  reacted: boolean,
  reactions: ReadonlyArray<PullRequestReaction>,
  onReact: (
    content: PullRequestReactionContent,
    reacted: boolean,
  ) => Promise<PullRequestReactionResult>,
  setPending: (update: (current: PendingReactions) => PendingReactions) => void,
) {
  const entry = { reacted, before: reactions };
  setPending((current) => new Map(current).set(content, entry));
  const result = await onReact(content, reacted);
  const saved = typeof result === "boolean" ? result : result.saved;
  const savedEntry = saved ? { ...entry, saved } : undefined;
  setPending((current) => {
    if (current.get(content) !== entry) return current;
    const next = new Map(current);
    if (savedEntry !== undefined) next.set(content, savedEntry);
    else next.delete(content);
    return next;
  });
  if (savedEntry !== undefined && typeof result !== "boolean" && result.synced !== undefined) {
    void result.synced.then(
      (synced) => {
        if (!synced) return;
        setPending((current) => {
          if (current.get(content) !== savedEntry) return current;
          const next = new Map(current);
          next.delete(content);
          return next;
        });
      },
      () => {},
    );
  }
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
