import {
  KIN_HOST_TROUBLE_CARD,
  KIN_TROUBLE_ACTION_LABELS,
  KinHostTroubleCard,
  formatKinWhen,
  kinBytesText,
  kinTroubleClosedLine,
  kinTroubleWords,
  type KinAgentId,
  type KinHostBackUpResult,
  type KinHostFreeSpaceResult,
  type KinHostRetryResult,
  type KinHostStatus,
  type KinTroubleAction,
  type KinTroubleCause,
  type KinWidget,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { kinFailure } from "./kinAnswers.ts";
import { kinSentences } from "./kinScreenState.ts";

/** Settings › Kin's computer, and the trouble card in the owner's chat: one set of words. */
export const KIN_HOST_COPY = {
  title: "Avalon Flow's computer",
  purpose: "How Avalon Flow's computer is doing.",
  space: "Space",
  backups: "Backups",
  agents: "Agents",
  about: "About",
  freeSpace: KIN_TROUBLE_ACTION_LABELS.free_space,
  freeing: "Clearing…",
  backUp: KIN_TROUBLE_ACTION_LABELS.back_up,
  backingUp: "Starting…",
  retry: KIN_TROUBLE_ACTION_LABELS.retry,
  retrying: "Trying…",
  copyDetails: KIN_TROUBLE_ACTION_LABELS.copy_details,
  copied: "Copied",
  details: "Technical details",
  unreadable: "Couldn't load how Avalon Flow's computer is doing.",
  onlyOwner: {
    title: "Avalon Flow's computer isn't open to you",
    detail: "Avalon Flow's computer is looked after by whoever runs this Avalon Flow.",
  },
  measuring: "Avalon Flow is still measuring what uses the space.",
  noSpaceReading: "Avalon Flow couldn't read how much space is left.",
  low: "Low",
  out: "Full",
  /** Under a low or full disk's bar: what to do, and what running out means. */
  lowDetail:
    "Free up space on Avalon Flow's computer. When it runs out, agents pause until some is freed.",
  failing: "Failing",
  notSetUp:
    "Nightly backups aren't set up on this computer. Whoever set up Avalon Flow's computer can turn them on.",
  noBackupYet: "No good backup yet",
  lastFailed: "Last try failed",
  version: "Version",
  restarted: "Last restarted",
  nothingFailing: "Nothing is failing.",
  signInOnComputer:
    "Sign in again from Avalon Flow on a computer: Settings › This computer › AI accounts.",
  kinData: "Avalon Flow's data",
  temporary: "Temporary files",
  everythingElse: "Everything else on this computer",
  fixed: "Fixed",
} as const;

/** A short name for each cause: a card's eyebrow and a failing row's title. */
const KIN_TROUBLE_TITLES: Readonly<Record<KinTroubleCause, string>> = {
  space: "Out of space",
  signin: "AI account signed out",
  access: "Model not allowed",
  model: "Model not offered",
  program: "AI program won't start",
  usage_limit: "Usage limit reached",
  daily_limit: "Daily limit reached",
  unreachable: "AI provider unreachable",
  connection: "Connection needs signing in",
  restart: "Avalon Flow restarted",
  backup: "No recent backup",
  unknown: "Something went wrong",
  memory: "Saved memory unavailable",
};

/**
 * A time on this device's clock: today's as a time alone, another day's with its date. `now` is
 * passed so a list draws every row against one instant.
 */
export const kinHostWhen =
  (now: number) =>
  (iso: string): string => {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return iso;
    return formatKinWhen(
      at,
      formatKinWhen(at, "date") === formatKinWhen(now, "date") ? "time" : "dateTime",
    );
  };

/** A time standing on its own, as a value: Today or Yesterday say so, so a time alone is never read as the wrong day. */
const kinHostWhenAlone =
  (now: number) =>
  (iso: string): string => {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return iso;
    const day = formatKinWhen(at, "date");
    if (day === formatKinWhen(now, "date")) return `Today, ${formatKinWhen(at, "time")}`;
    if (day === formatKinWhen(now - 86_400_000, "date"))
      return `Yesterday, ${formatKinWhen(at, "time")}`;
    return formatKinWhen(at, "dateTime");
  };

export interface KinTroubleActionView {
  readonly action: KinTroubleAction;
  readonly label: string;
}

export interface KinHostTroubleCardView {
  readonly cause: KinTroubleCause;
  readonly title: string;
  /** What is wrong, with the agents it stopped now: a system message's card stands for its text. */
  readonly what: string;
  /** What Kin is doing about it while open; when it is fixed and how many held turns ran after. */
  readonly line: string | null;
  /** The error's own short line, folded away, for whoever helps. */
  readonly detail: string | null;
  readonly actions: ReadonlyArray<KinTroubleActionView>;
  /** The connection it names, for Open connection to open that connection's own page. */
  readonly connectionId: string | null;
  /** The first agent it stopped, for Open agent. */
  readonly agentId: KinAgentId | null;
  /** Its AI account, for Sign in again to open that account's settings. */
  readonly instanceId: string | null;
  /** Where to sign in, for a client that can't open the account's settings itself. */
  readonly signInElsewhere: string | null;
  readonly closed: boolean;
  readonly accessibilityLabel: string;
}

const decodeTrouble = Schema.decodeUnknownOption(KinHostTroubleCard);

const actionsOf = (
  words: ReturnType<typeof kinTroubleWords>,
  detail: string | undefined,
): ReadonlyArray<KinTroubleActionView> =>
  words.actions
    .filter((action) => action !== "copy_details" || detail !== undefined)
    .map((action) => ({
      action,
      label: words.actionLabels?.[action] ?? KIN_TROUBLE_ACTION_LABELS[action],
    }));

/** The trouble card's live part; the message above it says what is wrong. */
export function kinHostTroubleCardView(
  widget: Pick<KinWidget, "type" | "state">,
  at: (iso: string) => string,
): KinHostTroubleCardView | null {
  if (widget.type !== KIN_HOST_TROUBLE_CARD) return null;
  const decoded = decodeTrouble(widget.state);
  if (Option.isNone(decoded)) return null;
  const card = decoded.value;
  const words = kinTroubleWords(card, at);
  const title = KIN_TROUBLE_TITLES[card.cause];
  const closed = card.closed !== null;
  const line = card.closed === null ? words.doing : kinTroubleClosedLine(card.closed, at);
  return {
    cause: card.cause,
    title: closed ? `${title} · ${KIN_HOST_COPY.fixed}` : title,
    what: words.what,
    line,
    detail: closed ? null : (card.detail ?? null),
    actions: closed ? [] : actionsOf(words, card.detail),
    connectionId: card.connection?.connectionId ?? null,
    agentId: card.agents[0]?.agentId ?? null,
    instanceId: card.agents.find((agent) => agent.instanceId !== undefined)?.instanceId ?? null,
    signInElsewhere:
      !closed && words.actions.includes("sign_in") ? KIN_HOST_COPY.signInOnComputer : null,
    closed,
    accessibilityLabel: kinSentences([title, words.what, line]),
  };
}

export interface KinHostSpaceView {
  /** "42 GB free of 250 GB". */
  readonly line: string;
  readonly level: "ok" | "low" | "out";
  /** How full, 0 to 1, for the one bar. */
  readonly used: number;
  readonly parts: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  /** Why there are no parts, when there are none on a host. */
  readonly partsNote: string | null;
}

export interface KinHostFailingView {
  readonly key: string;
  readonly cause: KinTroubleCause;
  /** The trouble's notice, drawn on the page with its own taps. */
  readonly widget: Pick<KinWidget, "type" | "state">;
}

export interface KinHostPageView {
  /** Null when the server couldn't read its disk. */
  readonly space: KinHostSpaceView | null;
  /** Free up space now: only where Kin has a clean to run (a Kin host). */
  readonly canFreeSpace: boolean;
  /** Null on a computer with no nightly backup at all (not a Kin host): the section hides. */
  readonly backup: {
    readonly title: string;
    readonly detail: string | null;
    readonly problem: string | null;
    readonly canBackUp: boolean;
  } | null;
  readonly running: string;
  /** "3 things waiting to run", while work is held; null when nothing waits. */
  readonly waiting: string | null;
  readonly failing: ReadonlyArray<KinHostFailingView>;
  /** Try again, beside the work it runs: only while something waits. A trouble's card has its own. */
  readonly canRetry: boolean;
  readonly version: string;
  readonly restarted: string;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Settings › Kin's computer, from the host's status. */
export function kinHostPageView(status: KinHostStatus, now: number): KinHostPageView {
  const at = kinHostWhenAlone(now);
  const { space, backup, agents } = status;
  const usage = space?.usage ?? null;
  // Kin's own (its data, builds and update backups), its temporary files, and the rest of the
  // disk: on a full disk the third is often what a person can't see anywhere else.
  const kin = usage === null ? 0 : (usage.data ?? 0) + (usage.builds ?? 0) + (usage.backups ?? 0);
  const temporary = usage?.temporary ?? 0;
  const parts =
    usage === null || space === null
      ? []
      : [
          { name: KIN_HOST_COPY.kinData, value: kinBytesText(kin) },
          { name: KIN_HOST_COPY.temporary, value: kinBytesText(temporary) },
          {
            name: KIN_HOST_COPY.everythingElse,
            value: kinBytesText(Math.max(0, space.totalBytes - space.freeBytes - kin - temporary)),
          },
        ];
  const failing = agents.troubles
    .filter((trouble) => trouble.card.cause !== "backup")
    .map((trouble) => ({
      key: trouble.widgetId,
      cause: trouble.card.cause,
      widget: { type: KIN_HOST_TROUBLE_CARD, state: trouble.card },
    }));
  return {
    space:
      space === null
        ? null
        : {
            line: `${kinBytesText(space.freeBytes)} free of ${kinBytesText(space.totalBytes)}`,
            level: space.level,
            used:
              space.totalBytes === 0
                ? 0
                : Math.min(1, Math.max(0, 1 - space.freeBytes / space.totalBytes)),
            parts,
            partsNote: status.host && parts.length === 0 ? KIN_HOST_COPY.measuring : null,
          },
    canFreeSpace: status.host,
    backup:
      backup === null
        ? null
        : !backup.configured
          ? { title: KIN_HOST_COPY.notSetUp, detail: null, problem: null, canBackUp: false }
          : {
              title:
                backup.lastGoodAt === null
                  ? KIN_HOST_COPY.noBackupYet
                  : `Last good backup: ${at(backup.lastGoodAt)}`,
              detail: backup.failed,
              problem: backup.failed === null ? null : KIN_HOST_COPY.lastFailed,
              canBackUp: true,
            },
    running:
      agents.running === 0
        ? "No agent is working right now"
        : `Agents are working on ${plural(agents.running, "thing", "things")} now`,
    waiting: agents.held === 0 ? null : `${plural(agents.held, "thing", "things")} waiting to run`,
    failing,
    canRetry: agents.held > 0,
    version: status.version,
    restarted: at(status.startedAt),
  };
}

/** Why a tap on Kin's computer didn't go through, in the words every Kin screen uses. */
export const kinHostFailed = (cause: unknown) =>
  kinFailure(cause, "Avalon Flow couldn't do that.").text;

/** What Free up space now did, in one line. */
export const kinFreeSpaceLine = (result: KinHostFreeSpaceResult) => {
  const builds = result.builds ?? 0;
  const backups = result.backups ?? 0;
  if (!result.ran || result.removed + builds + backups === 0) return "Nothing old to clear";
  // What went, by kind: "3 old versions of Kin, 2 old backups".
  const what = [
    ...(builds > 0
      ? [plural(builds, "old version of Avalon Flow", "old versions of Avalon Flow")]
      : []),
    ...(backups > 0 ? [plural(backups, "old backup", "old backups")] : []),
    ...(result.removed > 0 && builds + backups > 0 ? ["old temporary files"] : []),
  ].join(", ");
  if (result.freedBytes < 1024 ** 2)
    return what === "" ? "Cleared old temporary files" : `Cleared ${what}`;
  return what === ""
    ? `Gave back ${kinBytesText(result.freedBytes)}`
    : `Gave back ${kinBytesText(result.freedBytes)}: ${what}`;
};

/** What Back up now did, in one line. */
export const kinBackUpLine = (result: KinHostBackUpResult) =>
  result.started
    ? "Backup started. It takes a few minutes."
    : result.reason === "not_set_up"
      ? "Backups aren't set up on this computer yet."
      : result.reason === "unit_missing"
        ? "This computer has no backup service. Whoever set up Avalon Flow's computer can add it."
        : "The backup couldn't start. Whoever set up Avalon Flow's computer can look at its backup service.";

/** What Try again did, in one line. */
export const kinRetryLine = (result: KinHostRetryResult) =>
  result.requeued === 0
    ? "Nothing was waiting"
    : `Trying ${plural(result.requeued, "waiting thing", "waiting things")} again`;
