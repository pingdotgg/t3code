import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TokenmaxxingInput,
  type TokenmaxxingDay,
  type TokenmaxxingResult,
} from "@t3tools/contracts/tokenmaxxing";
import {
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import {
  isCompatibleUsageContractVersion,
  usageContributions,
  type EnvironmentUsage,
} from "@t3tools/shared/usageMerge";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { withoutUsageProviders } from "./usage.ts";
import type { EnvironmentUsageStatus } from "./usageSelection.ts";

type Host = Omit<EnvironmentUsageStatus, "pinned">;
export interface TokenmaxxingUsage {
  readonly environments: readonly Host[];
  readonly selectedEnvironments: readonly Host[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly window: UsageSummaryInput;
}

const sources: Record<UsageProviderKind, TokenmaxxingDay["source"] | null> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  grok: "grok",
  antigravity: "antigravity",
  pi: "pi",
  githubCopilot: "copilot",
  cursor: null,
  muse: null,
};

// A partial scan could replace an earlier full day on the reporting device.
export function tokenmaxxingDays({
  selectedEnvironments,
  hiddenProviders,
  window,
}: Omit<TokenmaxxingUsage, "environments">) {
  if (window.resolution === "hour" && window.sinceDay !== window.untilDay) return "hourly";
  const eligible: EnvironmentUsage[] = [];
  for (const host of withoutUsageProviders(selectedEnvironments, hiddenProviders)) {
    const { summary } = host;
    if (
      !host.isConnected ||
      !host.canReadDiagnostics ||
      host.error !== null ||
      host.accessRequests.length > 0 ||
      host.isPending ||
      !summary ||
      summary.notModified ||
      !isCompatibleUsageContractVersion(summary.contractVersion, USAGE_CONTRACT_VERSION) ||
      summary.sinceDay !== window.sinceDay ||
      summary.untilDay !== window.untilDay ||
      summary.timeZone !== window.timeZone ||
      summary.sources.some(
        ({ status, fingerprint, refreshing }) =>
          sources[fingerprint.provider] &&
          (refreshing || status === "failed" || status === "partial"),
      )
    )
      return "incomplete";
    eligible.push({ environmentId: host.environmentId, label: host.label, summary });
  }
  const contributions = usageContributions(eligible);
  const rows = new Map<string, TokenmaxxingDay>();
  for (const host of eligible) {
    for (const bucket of contributions.forEnvironment(host).buckets) {
      const source = sources[bucket.provider];
      if (!source) continue;
      const { day, totals } = bucket;
      if (day < window.sinceDay || day > window.untilDay) return "incomplete";
      const model = /^claude-/i.test(bucket.model)
        ? bucket.model.replaceAll(".", "-")
        : bucket.model;
      const key = JSON.stringify([day, source, model]);
      const prior = rows.get(key);
      const inputTokens = (prior?.inputTokens ?? 0) + totals.uncachedInputTokens;
      const outputTokens = (prior?.outputTokens ?? 0) + totals.outputTokens;
      const cacheReadTokens = (prior?.cacheReadTokens ?? 0) + totals.cachedInputTokens;
      const cacheCreationTokens = (prior?.cacheCreationTokens ?? 0) + totals.cacheCreationTokens;
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
      if (!totalTokens) continue;
      rows.set(key, {
        date: day,
        source,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        totalTokens,
        costUsd: (prior?.costUsd ?? 0) + bucket.costUsd,
      });
    }
  }
  return [...rows.values()];
}

interface State {
  readonly expanded: boolean;
  readonly reporter: EnvironmentId | null;
  readonly busy: boolean;
  readonly result: TokenmaxxingResult | null;
  readonly syncedReport?: TokenmaxxingInput;
}

const initial: State = { expanded: false, reporter: null, busy: false, result: null };
export const tokenmaxxingState = Atom.make<State>(initial);
const validRequest = Schema.is(TokenmaxxingInput);
const sameReport = Schema.toEquivalence(TokenmaxxingInput);

export function tokenmaxxingPanel(
  registry: AtomRegistry.AtomRegistry,
  command: ReturnType<typeof createServerEnvironmentAtoms>["tokenmaxxing"],
  reporters: readonly Pick<Host, "environmentId" | "label">[],
  state: State,
  usage: TokenmaxxingUsage,
  m: M,
) {
  const { busy, expanded } = state;
  const selected = reporters.find(({ environmentId }) => state.reporter === environmentId);
  const result = selected ? state.result : null;
  const login = result?.login;
  const run = async (environmentId: EnvironmentId, input: TokenmaxxingInput) => {
    if (
      registry.get(tokenmaxxingState).busy ||
      !registry.get(command.permissionAtom(environmentId))
    )
      return;
    const pending = {
      expanded: true,
      reporter: environmentId,
      busy: true,
      result: input.action === "status" ? null : result,
    };
    registry.set(tokenmaxxingState, pending);
    const outcome = await runAtomCommand(
      registry,
      command,
      { environmentId, input },
      { reportFailure: false },
    );
    if (registry.get(tokenmaxxingState) !== pending) return;
    registry.set(tokenmaxxingState, {
      ...pending,
      busy: false,
      ...(outcome._tag === "Success" && outcome.value.status === "synced"
        ? { syncedReport: input }
        : {}),
      result:
        outcome._tag === "Success"
          ? outcome.value
          : { status: "failed", login: pending.result?.login ?? null },
    });
  };
  const toggle = () => {
    if (busy) return;
    const host = selected ?? (reporters.length === 1 ? reporters[0] : undefined);
    if (!expanded && host) void run(host.environmentId, { action: "status" });
    else registry.set(tokenmaxxingState, { ...state, expanded: !expanded });
  };
  const targets = reporters.map(({ label, environmentId }) => ({
    label,
    environmentId,
    selected: selected?.environmentId === environmentId,
    choose: () => void run(environmentId, { action: "status" }),
  }));
  const status = result?.status;
  const link = !login && selected && status !== "failed";
  const actions: { label: string; primary: boolean; execute: () => void }[] = [];
  let preview: string | null = null;
  let models = "";
  let problem: string | null = null;
  let synced: string | null = null;
  if (expanded && selected && !busy) {
    const act = (label: string, input: TokenmaxxingInput, primary = false) =>
      actions.push({ label, primary, execute: () => void run(selected.environmentId, input) });
    if (status === "missing" || status === "signedOut") {
      problem = m(
        msg("On the reporting machine, install @851-labs/tokenmaxxing and run tokenmaxxing login."),
      );
    } else if (status === "changed") {
      problem = m(msg("The CLI account changed. Unlink and reconnect."));
    } else if (status === "failed" || status === "partial") {
      problem = m(msg("Sync could not be verified. Check the reporting machine and try again."));
    }
    if (link) act(m(msg("Link CLI account")), { action: "link" }, true);
    else if (login && (status === "linked" || status === "synced")) {
      const days = tokenmaxxingDays(usage);
      if (days === "hourly") problem = m(msg("Choose a range of whole days."));
      else if (days === "incomplete")
        problem = m(msg("Wait for all selected environments to finish reporting."));
      else if (days.length === 0) problem = m(msg("No supported usage in this range."));
      else if (days.length > 1000) problem = m(msg("Select a shorter date range."));
      else {
        const input = { action: "sync", expectedLogin: login, days } as const;
        if (!validRequest(input))
          problem = m(msg("Check model names and token totals before syncing."));
        else {
          if (state.syncedReport && sameReport(input, state.syncedReport))
            synced = m(msg("Synced"));
          const tokens = formatTokens(days.reduce((n, d) => n + d.totalTokens, 0));
          const cost = formatUsd(days.reduce((n, d) => n + d.costUsd, 0));
          preview = [
            usage.window.sinceDay + " – " + usage.window.untilDay,
            m(msg`${{ tokens }} tokens`),
            cost,
          ].join(" · ");
          models = [...new Set(days.map((day) => day.source + " / " + day.model))].join(" · ");
          act(m(msg("Sync now")), input, true);
        }
      }
    } else act(m(msg("Retry")), { action: "status" });
    if (login) act(m(msg("Unlink")), { action: "unlink", expectedLogin: login });
  }
  return {
    title: m(msg("Tokenmaxxing")),
    expanded,
    busy,
    toggle,
    targets,
    actions,
    problem,
    preview,
    models,
    account: login ? "@" + login : null,
    synced,
    machines: usage.selectedEnvironments.map((host) => host.label).join(", "),
    prompt: m(msg("Choose one reporting machine with a signed-in Tokenmaxxing CLI.")),
    disclosure: m(
      msg(
        "Daily token and cost totals by agent and model are public. Turn off other syncs for these logs to avoid double counting or replacing totals.",
      ),
    ),
  };
}
