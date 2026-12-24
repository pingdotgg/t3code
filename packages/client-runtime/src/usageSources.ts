import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { parseUrl } from "@t3tools/shared/url";
import { type M, mSource, msg } from "gt-i18n";

import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixRow,
  type MatrixState,
  sortMatrixRows,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  isBlankSecretDraft,
  type SecretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
} from "./secretRequest.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

type UsageSources = ServerSettings["usageLimitSources"];
export type UsageSourceKind = UsageLimitSourceConfig["kind"];

export const usageSourceKindLabel = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http" ? resolve(msg("HTTP quota source")) : "CLI Proxy";

/** The ID to save a source under: that of the same one, or one no other source uses. */
export function usageSourceId(
  url: string,
  sources: UsageSources,
  kind: UsageSourceKind = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  const slug = (parseUrl(url)?.host ?? url)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

/** Whether a source can be saved with this address. A hub's is checked when it is first read. */
export function isUsageSourceUrl(kind: UsageSourceKind, url: string): boolean {
  if (kind !== "http") return url !== "";
  const endpoint = parseUrl(url);
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}

export interface UsageSourceCell {
  readonly environment: ProvidersEnvironment;
  readonly id: UsageLimitSourceId;
  readonly source: UsageLimitSourceConfig;
}

/** A place quotas are read from, once for every environment that reads it. */
export interface UsageSourceRow extends MatrixRow {
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly cells: ReadonlyArray<UsageSourceCell>;
}

const usageSourceKey = ({ kind, url }: Pick<UsageLimitSourceConfig, "kind" | "url">) =>
  `${kind}:${url}`;

export function buildUsageSourceRows(
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<UsageSourceRow> {
  const found = new Map<string, UsageSourceCell[]>();
  for (const environment of environments) {
    for (const [id, source] of Object.entries(
      environment.config?.settings.usageLimitSources ?? {},
    )) {
      const key = usageSourceKey(source);
      const cells = found.get(key) ?? [];
      cells.push({ environment, id: UsageLimitSourceId.make(id), source });
      found.set(key, cells);
    }
  }
  const unread = environments.flatMap(({ environmentId, online, config }) =>
    online && config === null
      ? [[environmentId, { kind: "unknown", failed: false } satisfies MatrixState] as const]
      : [],
  );
  return sortMatrixRows(
    [...found].map(([key, cells]): UsageSourceRow => {
      const { kind, url } = cells[0]!.source;
      return {
        key,
        kind,
        url,
        cells,
        name: cells.map(({ source }) => source.label?.trim()).find(Boolean) ?? url,
        states: new Map<EnvironmentId, MatrixState>([
          ...unread,
          ...cells.map(
            ({ environment, source }) =>
              [environment.environmentId, { kind: source.enabled ? "on" : "off" }] as const,
          ),
        ]),
        added: new Set(cells.map(({ environment }) => environment.environmentId)),
      };
    }),
  );
}

/** Why a session can't change an environment's sources, in one short line, or null when it can. */
export function usageSourceLock(
  { canManage, config }: ProvidersEnvironment,
  /** One of them, or all when left out. */
  id = "",
) {
  if (!canManage) {
    return msg("View only");
  }
  const policy: ManagedPolicySummary | undefined = config?.managedPolicy;
  return policy !== undefined && isManagedSettingPath(policy, `usageLimitSources.${id}`)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

interface SentUsageSource {
  readonly source: UsageLimitSourceConfig;
  /** Where it replaces one with the same address, so finding it there later proves nothing. */
  readonly replaces: ReadonlyArray<EnvironmentId>;
}

export interface UsageSourceForm {
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly label: string;
  readonly key: SecretSettingDraft;
  readonly attempted: boolean;
  readonly choice: EnvironmentFormChoice<ProvidersEnvironment, SentUsageSource>;
}

const NO_KEY: SecretSettingDraft = { sourceId: null, text: "" };

export const usageSourceForm = (
  environments: ReadonlyArray<ProvidersEnvironment>,
): UsageSourceForm => ({
  kind: "cliproxy",
  url: "",
  label: "",
  key: NO_KEY,
  attempted: false,
  choice: environmentFormChoice(environments.length === 1 ? [environments[0]!.environmentId] : []),
});

/** A reference names a secret of one environment, so it goes once the environments change. */
export const toggleUsageSourceEnvironment = (
  form: UsageSourceForm,
  environmentId: EnvironmentId,
): UsageSourceForm => ({
  ...form,
  key: form.key.sourceId === null ? form.key : NO_KEY,
  choice: toggleFormEnvironment(form.choice, environmentId),
});

export const hasUsageSourceInput = ({ url, label, key }: UsageSourceForm): boolean =>
  url.trim() !== "" || label.trim() !== "" || !isBlankSecretDraft(key);

export type UsageSourceProblem = "url" | "key";

const sameSource = (held: UsageLimitSourceConfig, sent: UsageLimitSourceConfig) =>
  held.kind === sent.kind && held.url === sent.url && (held.label ?? "") === (sent.label ?? "");

/** What the form shows, from the environments as they are now. */
export function usageSourceView(
  form: UsageSourceForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { attempt } = form.choice;
  const targets = environmentFormTargets({
    environments,
    choice: form.choice,
    // A reply can get lost after the write landed.
    landed: (attempt?.outcome.failed ?? []).flatMap(({ environment: { environmentId } }) => {
      const now = environments.find((entry) => entry.environmentId === environmentId);
      const { source, replaces } = attempt!.draft;
      return !replaces.includes(environmentId) &&
        Object.values(now?.config?.settings.usageLimitSources ?? {}).some((held) =>
          sameSource(held, source),
        )
        ? [environmentId]
        : [];
    }),
    ready: ({ config }) => config !== null,
    lock: (environment) => usageSourceLock(environment),
    lists: () => true,
  });
  const picked = targets.listed.flatMap((entry) => (entry.picked ? [entry.environment] : []));
  const secretSources =
    picked.length === 1 ? settingSecretSources(picked[0]!.config, undefined, resolve) : [];
  const url = form.url.trim();
  const label = form.label.trim();
  const key = secretSettingDraftValue(form.key, secretSources);
  const managementKey = typeof key === "string" ? key.trim() : key;
  const problems = new Map<UsageSourceProblem, string>();
  if (!isUsageSourceUrl(form.kind, url)) {
    problems.set(
      "url",
      url === ""
        ? resolve(msg("Enter the address."))
        : resolve(msg("Enter an http:// or https:// URL without a user name or password.")),
    );
  }
  if (managementKey === undefined) {
    problems.set(
      "key",
      secretSources.find(({ id }) => id === form.key.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    );
  } else if (form.kind !== "http" && managementKey === "") {
    problems.set("key", resolve(msg("Enter the management key.")));
  }
  return {
    targets,
    secretSources,
    problems,
    source:
      problems.size > 0 || managementKey === undefined
        ? null
        : ({
            kind: form.kind,
            ...(label === "" ? {} : { label }),
            url,
            managementKey,
            enabled: true,
          } satisfies UsageLimitSourceConfig),
  };
}

type UpdateUsageSources = (
  environmentId: EnvironmentId,
  patch: {
    readonly usageLimitSources: Readonly<Record<UsageLimitSourceId, UsageLimitSourceConfig | null>>;
  },
) => Promise<AtomCommandResult<unknown, unknown>>;

export const sameSentUsageSource = (left: SentUsageSource, right: SentUsageSource) =>
  JSON.stringify(left.source) === JSON.stringify(right.source);

/** Adds the source to each environment, or replaces the one there with the same address. */
export async function addUsageSourceTo(
  environments: ReadonlyArray<ProvidersEnvironment>,
  source: UsageLimitSourceConfig,
  /** The environment's sources now, not when the form last rendered. */
  currentSources: (environmentId: EnvironmentId) => UsageSources | undefined,
  update: UpdateUsageSources,
  /** The form's last try, which can have failed on an environment this one leaves out. */
  earlier: SentUsageSource | undefined,
): Promise<{
  readonly sent: SentUsageSource;
  readonly outcome: EnvironmentWriteOutcome<ProvidersEnvironment>;
}> {
  const ids = new Map(
    environments.map(({ environmentId }) => {
      const current = currentSources(environmentId) ?? {};
      const id = usageSourceId(source.url, current, source.kind);
      return [environmentId, { id, replaces: Object.hasOwn(current, id) }] as const;
    }),
  );
  const replaced = [...ids].flatMap(([environmentId, { replaces }]) =>
    replaces ? [environmentId] : [],
  );
  return {
    sent: {
      source,
      replaces: [
        ...new Set([
          // Another source's replacements say nothing about this one.
          ...(earlier && sameSentUsageSource(earlier, { source, replaces: [] })
            ? earlier.replaces
            : []),
          ...replaced,
        ]),
      ],
    },
    outcome: await writeToEnvironments(environments, ({ environmentId }) =>
      update(environmentId, { usageLimitSources: { [ids.get(environmentId)!.id]: source } }),
    ),
  };
}

export const removeUsageSource = (
  cells: ReadonlyArray<UsageSourceCell>,
  update: UpdateUsageSources,
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> =>
  writeToEnvironments(
    // One environment can have the same address twice, and one write removes both.
    [...new Set(cells.map(({ environment }) => environment))],
    ({ environmentId }) =>
      update(environmentId, {
        usageLimitSources: Object.fromEntries(
          cells.flatMap(({ environment, id }) =>
            environment.environmentId === environmentId ? [[id, null]] : [],
          ),
        ),
      }),
  );
