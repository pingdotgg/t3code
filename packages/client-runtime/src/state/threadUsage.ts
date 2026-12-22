import type { OrchestrationV2DelegatedTaskUsage, ThreadLimitShares } from "@t3tools/contracts";
import { sumTurnTokens } from "@t3tools/shared/turnTokens";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];
type Account = ThreadLimitShares["accounts"][number];
type Window = Account["windows"][number];

export interface ThreadUsageTurn {
  readonly turn: Account["turns"][number];
  /** What turns are compared by: percent of the first limit, or tokens. Null when unknown. */
  readonly amount: number | null;
}

export interface ThreadUsageAccount {
  /** Null while usage is only known in tokens, across whichever accounts the thread used. */
  readonly account: Account | null;
  /** Limits with a known share, the general ones ahead of a single model's own. */
  readonly windows: ReadonlyArray<
    Window & { readonly share: NonNullable<Window["share"]>; readonly general: boolean }
  >;
  /** General limits that moved too little so far to work out a share. */
  readonly waiting: ReadonlyArray<Window>;
  readonly tokens: Tokens;
  readonly countedTurns: number;
  /** Newest first, ending at the oldest turn with a known amount. */
  readonly turns: ReadonlyArray<ThreadUsageTurn>;
  /** Counted turns too far back to be listed in `turns`. */
  readonly unlistedTurns: number;
}

export interface ThreadUsageSummary {
  readonly finishedTurns: number;
  readonly countedTurns: number;
  /** One per account with a known share, or a single one in tokens while there is none. */
  readonly accounts: ReadonlyArray<ThreadUsageAccount>;
}

/** Providers list an account's general limits ahead of a single model's own. */
const isGeneral = (window: Window, { windows }: Account) =>
  windows.find(({ kind }) => kind === window.kind) === window;

function accountUsage(
  { account, windows, waiting }: Pick<ThreadUsageAccount, "account" | "windows" | "waiting">,
  sources: ReadonlyArray<Account>,
): ThreadUsageAccount[] {
  const main = windows[0];
  const turns = sources
    .flatMap((source) => source.turns)
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
    .map((turn) => ({
      turn,
      amount: main
        ? (turn.shares.find(({ windowId }) => windowId === main.id)?.percent ?? null)
        : (turn.tokens?.totalTokens ?? null),
    }));
  const counted = turns.flatMap(({ turn, amount }) =>
    amount !== null && turn.tokens ? [turn.tokens] : [],
  );
  const tokens = sumTurnTokens([...counted, ...sources.flatMap(({ older }) => older.tokens ?? [])]);
  if (!tokens) return [];
  const unlistedTurns = sources.reduce((total, { older }) => total + older.countedTurns, 0);
  return [
    {
      account,
      windows,
      waiting,
      tokens,
      countedTurns: counted.length + unlistedTurns,
      turns: turns.slice(0, turns.findLastIndex(({ amount }) => amount !== null) + 1),
      unlistedTurns,
    },
  ];
}

/** What a thread used, by account; null when no turn has a token count. */
export function summarizeThreadUsage(shares: ThreadLimitShares): ThreadUsageSummary | null {
  const known = shares.accounts.map((account) => ({
    account,
    windows: account.windows
      .flatMap((window) =>
        window.share
          ? [{ ...window, share: window.share, general: isGeneral(window, account) }]
          : [],
      )
      .sort((a, b) => Number(b.general) - Number(a.general)),
    waiting: account.windows.filter(
      (window) =>
        isGeneral(window, account) &&
        window.observedPercentagePoints < shares.neededPercentagePoints &&
        account.turns.some(({ tokens }) => tokens),
    ),
  }));
  const shared = known.flatMap((entry) =>
    entry.windows.length === 0 ? [] : accountUsage(entry, [entry.account]),
  );
  const accounts =
    shared.length > 0
      ? shared
      : accountUsage(
          { account: null, windows: [], waiting: known.flatMap(({ waiting }) => waiting) },
          shares.accounts,
        );
  if (accounts.length === 0) return null;
  return {
    finishedTurns: shares.accounts.reduce(
      (total, { turns, older }) => total + turns.length + older.finishedTurns,
      0,
    ),
    countedTurns: accounts.reduce((total, { countedTurns }) => total + countedTurns, 0),
    accounts,
  };
}
