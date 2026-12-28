import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { parseUrl } from "@t3tools/shared/url";
import { isLocalUsageEndpoint } from "@t3tools/shared/usageLimits";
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
  type RefusedWrite,
  sortMatrixRows,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { type ProvidersEnvironment, providerSettingLock } from "./providersMatrix.ts";
import {
  isBlankSecretDraft,
  type SecretForUrl,
  secretForUrlOrSaved,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
} from "./secretRequest.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

type UsageSources = ServerSettings["usageLimitSources"];
export type UsageSourceKind = UsageLimitSourceConfig["kind"];

export const usageSourceKindLabel = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http" ? resolve(msg("HTTP quota source")) : resolve(msg("CLIProxyAPI hub"));

/** The name given to a source, or the host it is read from. */
export const usageSourceName = ({
  label,
  url,
}: Pick<UsageLimitSourceConfig, "label" | "url">): string =>
  label?.trim() || parseUrl(url)?.host || url;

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

/** Why a source can't be saved with this address, or null when it can. */
export function usageSourceUrlProblem(url: string, resolve: M = mSource): string | null {
  if (url === "") return resolve(msg("Enter the address."));
  const endpoint = parseUrl(url);
  return endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
    ? null
    : resolve(msg("Enter an http:// or https:// URL without a user name or password."));
}

/** The other source an environment reads from this address, which can't be saved twice. */
export const usageSourceWithUrl = (
  sources: UsageSources,
  { kind, url }: Pick<UsageLimitSourceConfig, "kind" | "url">,
  /** The one being edited. */
  except: UsageLimitSourceId | undefined,
): UsageLimitSourceConfig | undefined =>
  Object.entries(sources).find(
    ([id, source]) => id !== except && source.kind === kind && source.url === url,
  )?.[1];

export const usageSourceUrlTaken = (
  source: Pick<UsageLimitSourceConfig, "label" | "url">,
  resolve: M = mSource,
): string => resolve(msg`${{ name: usageSourceName(source) }} already uses this URL.`);

/** Why a source can't be saved with this key, or null when it can. */
export function usageSourceKeyProblem(
  kind: UsageSourceKind,
  key: SecretForUrl,
  resolve: M = mSource,
): string | null {
  if (key.refused) {
    return resolve(
      msg(
        "This secret was saved for the old URL. Pick another one, or remove this source and add it again.",
      ),
    );
  }
  if (kind === "http" || key.value !== "") return null;
  return key.leftBehind
    ? usageSourceKeyNote(kind, resolve)
    : resolve(msg("Enter the management key."));
}

/** Said while a new address leaves the saved key behind and none is entered. */
export const usageSourceKeyNote = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http"
    ? resolve(
        msg("The saved token isn't sent to a new URL. Enter it again if the new URL needs it."),
      )
    : resolve(msg("The saved key isn't sent to a new URL. Enter it again."));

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

/** Why an environment couldn't read a source it has turned on. */
export const usageSourceError = ({ environment, id, source }: UsageSourceCell) =>
  source.enabled
    ? environment.config?.usageLimitSources?.find((reading) => reading.id === id)?.error
    : undefined;

const isLocalHttpSource = ({ kind, url }: Pick<UsageLimitSourceConfig, "kind" | "url">) =>
  kind === "http" && isLocalUsageEndpoint(url);

const usageSourceKey = (source: UsageLimitSourceConfig, environmentId: EnvironmentId) =>
  isLocalHttpSource(source)
    ? JSON.stringify([source.kind, source.url, environmentId])
    : `${source.kind}:${source.url}`;

export function buildUsageSourceRows(
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<UsageSourceRow> {
  const found = new Map<string, UsageSourceCell[]>();
  for (const environment of environments) {
    for (const [id, source] of Object.entries(
      environment.config?.settings.usageLimitSources ?? {},
    )) {
      const key = usageSourceKey(source, environment.environmentId);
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
      const { environment, source } = cells[0]!;
      const { kind, url } = source;
      // Offline machines have neither a grid column nor a label from matrixCount.
      const owner =
        !environment.online && isLocalHttpSource(source) ? environment.label : undefined;
      const label = cells.map(({ source }) => source.label?.trim()).find(Boolean);
      const name = usageSourceName({ label, url });
      return {
        key,
        kind,
        url,
        cells,
        name,
        // Two unnamed sources on one host only differ in their address.
        detail: owner,
        grid: { name, detail: owner === undefined ? url : `${owner} · ${url}` },
        states: new Map<EnvironmentId, MatrixState>([
          ...unread,
          ...cells.map((cell): readonly [EnvironmentId, MatrixState] => [
            cell.environment.environmentId,
            usageSourceError(cell) !== undefined
              ? { kind: "failed", text: msg("Couldn't read limits") }
              : { kind: cell.source.enabled ? "on" : "off" },
          ]),
        ]),
        added: new Set(cells.map(({ environment }) => environment.environmentId)),
      };
    }),
  );
}

/** The second line of a plain row: why its limits can't be read, or what it is. */
export function usageSourceRowNote(
  { kind, url, cells }: UsageSourceRow,
  resolve: M = mSource,
): { readonly tone: "danger" | "muted"; readonly text: string } {
  const error = cells.map(usageSourceError).find((text) => text !== undefined);
  return error === undefined
    ? { tone: "muted", text: `${usageSourceKindLabel(kind, resolve)} · ${url}` }
    : { tone: "danger", text: error };
}

/** Why a session can't change an environment's sources, in one short line, or null when it can. */
export const usageSourceLock = (
  environment: ProvidersEnvironment,
  /** One of them, or all when left out. */
  id = "",
) => providerSettingLock(environment, `usageLimitSources.${id}`);

interface SentUsageSource {
  readonly source: UsageLimitSourceConfig;
  /** Where the same one was before, so finding it there later proves nothing. */
  readonly had: ReadonlyArray<EnvironmentId>;
}

export interface UsageSourceForm {
  /** Null while adding one. */
  readonly editing: UsageSourceRow | null;
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly label: string;
  readonly key: SecretSettingDraft;
  readonly attempted: boolean;
  readonly choice: EnvironmentFormChoice<ProvidersEnvironment, SentUsageSource>;
}

const NO_KEY = secretSettingDraft(undefined);

export function usageSourceForm(
  environments: ReadonlyArray<ProvidersEnvironment>,
  editing: UsageSourceRow | null,
): UsageSourceForm {
  const cells = editing?.cells ?? [];
  const [only, ...others] = cells;
  return {
    editing,
    kind: editing?.kind ?? "cliproxy",
    url: editing?.url ?? "",
    label: cells.map(({ source }) => source.label).find(Boolean) ?? "",
    // A reference names a secret of one environment.
    key:
      only === undefined || others.length > 0
        ? NO_KEY
        : secretSettingDraft(only.source.managementKey),
    attempted: false,
    choice: environmentFormChoice(
      editing !== null
        ? cells.map(({ environment }) => environment.environmentId)
        : environments.length === 1
          ? [environments[0]!.environmentId]
          : [],
    ),
  };
}

/** A reference names a secret of one environment, so it goes once the environments change. */
export const toggleUsageSourceEnvironment = (
  form: UsageSourceForm,
  environmentId: EnvironmentId,
): UsageSourceForm => ({
  ...form,
  key: form.key.sourceId === null ? form.key : NO_KEY,
  choice: toggleFormEnvironment(form.choice, environmentId),
});

export function hasUsageSourceInput({ editing, url, label, key }: UsageSourceForm): boolean {
  const opened = usageSourceForm([], editing);
  return (
    url.trim() !== opened.url ||
    label.trim() !== opened.label ||
    (key.sourceId === null
      ? !isBlankSecretDraft(key)
      : key.sourceId !== opened.key.sourceId || key.text !== opened.key.text)
  );
}

export type UsageSourceProblem = "url" | "key";

const sameSource = (held: UsageLimitSourceConfig, sent: UsageLimitSourceConfig) =>
  held.kind === sent.kind && held.url === sent.url && (held.label ?? "") === (sent.label ?? "");

/** What the form shows, from the environments as they are now. */
export function usageSourceView(
  form: UsageSourceForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { editing } = form;
  const { attempt } = form.choice;
  const cellOn = ({ environmentId }: ProvidersEnvironment) =>
    editing?.cells.find(({ environment }) => environment.environmentId === environmentId);
  const targets = environmentFormTargets({
    environments,
    choice: form.choice,
    // A reply can get lost after the write landed.
    landed: (attempt?.outcome.failed ?? []).flatMap(({ environment: { environmentId } }) => {
      const now = environments.find((entry) => entry.environmentId === environmentId);
      const { source, had } = attempt!.draft;
      return !had.includes(environmentId) &&
        Object.values(now?.config?.settings.usageLimitSources ?? {}).some((held) =>
          sameSource(held, source),
        )
        ? [environmentId]
        : [];
    }),
    ready: ({ config }) => config !== null,
    lock: (environment) => usageSourceLock(environment, cellOn(environment)?.id),
    lists: (environment) => editing === null || cellOn(environment) !== undefined,
  });
  const picked = targets.listed.flatMap((entry) => (entry.picked ? [entry.environment] : []));
  // As they are now, or as they were when the form opened while an environment is offline.
  const saved = picked.flatMap((environment) => {
    const cell = cellOn(environment);
    return cell === undefined
      ? []
      : [readSource(environment.config?.settings.usageLimitSources ?? {}, cell.id) ?? cell.source];
  });
  const secretSources =
    picked.length === 1
      ? settingSecretSources(picked[0]!.config, saved[0]?.managementKey, resolve)
      : [];
  const url = form.url.trim();
  const label = form.label.trim();
  const key = secretSettingDraftValue(form.key, secretSources);
  const managementKey = typeof key === "string" ? key.trim() : key;
  const problems = new Map<UsageSourceProblem, string>();
  const taken = targets.chosen.flatMap(
    (environment) =>
      usageSourceWithUrl(
        environment.config?.settings.usageLimitSources ?? {},
        { kind: form.kind, url },
        cellOn(environment)?.id,
      ) ?? [],
  )[0];
  const urlProblem =
    usageSourceUrlProblem(url, resolve) ?? (taken && usageSourceUrlTaken(taken, resolve));
  if (urlProblem !== undefined) problems.set("url", urlProblem);
  const keys = (saved.length === 0 ? [null] : saved).map((held) =>
    secretForUrlOrSaved(
      held && { url: held.url, secret: held.managementKey },
      url,
      managementKey ?? "",
    ),
  );
  if (managementKey === undefined) {
    problems.set(
      "key",
      secretSources.find(({ id }) => id === form.key.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    );
  } else {
    const keyProblem = keys
      .map((entry) => usageSourceKeyProblem(form.kind, entry, resolve))
      .find((problem) => problem !== null);
    if (keyProblem !== undefined) problems.set("key", keyProblem);
  }
  return {
    targets,
    secretSources,
    problems,
    /** Whether a key is saved for this address, which stays unless another is typed. */
    storedKey: keys.some(({ stored }) => stored),
    keyNote:
      managementKey === "" && keys.some(({ leftBehind }) => leftBehind)
        ? usageSourceKeyNote(form.kind, resolve)
        : null,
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

const readSource = (sources: UsageSources, id: UsageLimitSourceId) =>
  Object.hasOwn(sources, id) ? sources[id] : undefined;

const REMOVED: RefusedWrite = { refused: msg("This usage source no longer exists.") };

/** Adds the source to each environment, or saves the edited one there. */
export async function saveUsageSource(
  environments: ReadonlyArray<ProvidersEnvironment>,
  { editing, choice }: UsageSourceForm,
  source: UsageLimitSourceConfig,
  /** The environment's sources now, not when the form last rendered. */
  currentSources: (environmentId: EnvironmentId) => UsageSources | undefined,
  update: UpdateUsageSources,
): Promise<{
  readonly sent: SentUsageSource;
  readonly outcome: EnvironmentWriteOutcome<ProvidersEnvironment>;
}> {
  const sent: SentUsageSource = {
    source,
    // The last try can have failed on an environment this one leaves out.
    had: [
      ...new Set([
        ...(choice.attempt && sameSource(choice.attempt.draft.source, source)
          ? choice.attempt.draft.had
          : []),
        ...environments.flatMap(({ environmentId }) =>
          Object.values(currentSources(environmentId) ?? {}).some((held) =>
            sameSource(held, source),
          )
            ? [environmentId]
            : [],
        ),
      ]),
    ],
  };
  const outcome = await writeToEnvironments(environments, async ({ environmentId }) => {
    const current = currentSources(environmentId) ?? {};
    const id =
      editing === null
        ? usageSourceId(source.url, current, source.kind)
        : editing.cells.find(({ environment }) => environment.environmentId === environmentId)?.id;
    const saved = id === undefined ? undefined : readSource(current, id);
    // Saving would add back one that was removed meanwhile.
    if (id === undefined || (editing !== null && saved === undefined)) return REMOVED;
    return update(environmentId, {
      usageLimitSources: {
        [id]: {
          ...source,
          managementKey: secretForUrlOrSaved(
            saved === undefined ? null : { url: saved.url, secret: saved.managementKey },
            source.url,
            source.managementKey,
          ).value,
          enabled: editing === null || (saved?.enabled ?? true),
        },
      },
    });
  });
  return { sent, outcome };
}

/** One per environment, which can have the same address twice. */
export const usageSourceSwitchTargets = ({
  cells,
}: UsageSourceRow): ReadonlyArray<SwitchTarget<ProvidersEnvironment>> => [
  ...new Map(
    cells
      .filter(({ environment }) => environment.online)
      .map(({ environment, id, source }) => {
        const lock = usageSourceLock(environment, id);
        return [
          environment.environmentId,
          { environment, on: source.enabled, blocked: { on: lock, off: lock } },
        ] as const;
      }),
  ).values(),
];

export const setUsageSourceEnabled = (
  { cells }: UsageSourceRow,
  { environmentId }: ProvidersEnvironment,
  enabled: boolean,
  update: UpdateUsageSources,
) =>
  update(environmentId, {
    usageLimitSources: Object.fromEntries(
      cells.flatMap(({ environment, id, source }) =>
        environment.environmentId === environmentId ? [[id, { ...source, enabled }]] : [],
      ),
    ),
  });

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
