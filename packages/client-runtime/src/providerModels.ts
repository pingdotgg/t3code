import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type {
  ModelPreferences,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { foldSearchText } from "@t3tools/shared/path";
import {
  applyServerSettingsPatch,
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, type Msg, msg, part, plural } from "gt-i18n";

import { readInstanceCustomModels, supportsCustomModels } from "./customModelEditor.ts";
import { sortModelsForProviderInstance } from "./modelOrdering.ts";
import { isReasoningControl } from "./modelTraits.ts";
import type { ProviderInstanceDescription } from "./providerInstanceSettings.ts";
import { type AtomCommandResult, isEnvironmentRpcUnavailable } from "./state/runtime.ts";

const FILTER_THRESHOLD = 8;
const FOLD_ROWS = 20;
// Folding away only a few rows costs a click and saves no space.
const FOLD_THRESHOLD = 25;

const PROVIDER_ALIAS_SLUGS = new Set(["default", "auto"]);

const hasReasoningControl = (model: ServerProviderModel): boolean =>
  (model.capabilities?.optionDescriptors ?? []).some(isReasoningControl);

// Reasoning is the norm, so only its absence is labeled, and only when other models have it.
// Custom and null capabilities are fallbacks or user-written, not discovered, so they prove nothing.
// Alias slugs ("default", Cursor's "auto") defer to the provider's own model choice, so reasoning is unknown.
export function describeModelCapabilities(
  model: ServerProviderModel,
  flagMissingReasoning: boolean,
  resolve: M,
): string[] {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const labels: string[] = [];
  const hasFastMode = descriptors.some(
    (descriptor) =>
      descriptor.id === "fastMode" ||
      (descriptor.id === "serviceTier" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
  );
  if (hasFastMode) labels.push(resolve(msg("Fast mode")));
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    model.capabilities &&
    !PROVIDER_ALIAS_SLUGS.has(model.slug) &&
    !hasReasoningControl(model)
  ) {
    labels.push(resolve(msg("No reasoning")));
  }
  return labels;
}

/** The provider's reported models and the saved custom ones, which it may not report yet. */
export function providerModelsForDisplay(
  liveModels: ReadonlyArray<ServerProviderModel> | undefined,
  customModels: ReadonlyArray<CustomModelDefinition>,
): ReadonlyArray<ServerProviderModel> {
  const serverModels = (liveModels ?? []).filter((model) => !model.isCustom);
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  const liveCustom = new Map(
    (liveModels ?? []).flatMap((model) => (model.isCustom ? [[model.slug, model] as const] : [])),
  );
  return [
    ...serverModels,
    ...customModels
      .filter(({ slug }) => !serverSlugs.has(slug))
      .map(({ slug, name, capabilities }) => ({
        slug,
        name,
        isCustom: true,
        capabilities: capabilities ?? liveCustom.get(slug)?.capabilities ?? null,
      })),
  ];
}

export type ProviderModelGroup = "favorite" | "visible" | "hidden";

export interface ListedModel {
  readonly model: ServerProviderModel;
  readonly group: ProviderModelGroup;
  /** Left out of the model picker. A custom model always shows there. */
  readonly hidden: boolean;
}

export interface ProviderModelLists {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
}

/** Favorites, then the shown models, then the hidden ones, each in the saved order. */
export function listProviderModels(
  { models, hiddenModels, favoriteModels, modelOrder }: ProviderModelLists,
  /** Keeps a model toggled on its own in its group: true for hidden. */
  held: ReadonlyMap<string, boolean>,
  filter: string,
) {
  const hidden = new Set(hiddenModels);
  const favorites = new Set(favoriteModels);
  const reported = new Set(models.map((model) => model.slug));
  // A favorite the provider no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreported = favoriteModels.flatMap((slug): ServerProviderModel[] =>
    reported.has(slug) ? [] : [{ slug, name: slug, isCustom: false, capabilities: null }],
  );
  const placed = sortModelsForProviderInstance([...models, ...unreported], { modelOrder }).map(
    (model): ListedModel => ({
      model,
      hidden: !model.isCustom && hidden.has(model.slug),
      group: favorites.has(model.slug)
        ? "favorite"
        : !model.isCustom && (held.get(model.slug) ?? hidden.has(model.slug))
          ? "hidden"
          : "visible",
    }),
  );
  const rows = (["favorite", "visible", "hidden"] as const).flatMap((group) =>
    placed.filter((row) => row.group === group),
  );
  const builtIn = models.filter((model) => !model.isCustom);
  const filterable = models.length > FILTER_THRESHOLD;
  const needle = foldSearchText(filter.trim());
  const filtering = filterable && needle.length > 0;
  return {
    rows,
    /** The rows the filter leaves. */
    shown: filtering
      ? rows.filter(
          ({ model }) =>
            foldSearchText(model.name).includes(needle) ||
            foldSearchText(model.slug).includes(needle),
        )
      : rows,
    filterable,
    filtering,
    builtIn,
    allBuiltInHidden: builtIn.length > 0 && builtIn.every(({ slug }) => hidden.has(slug)),
    favoriteCount: rows.filter(({ group }) => group === "favorite").length,
    hiddenCount: rows.filter((row) => row.hidden).length,
    flagMissingReasoning: models.some(hasReasoningControl),
  };
}

export type ProviderModelListing = ReturnType<typeof listProviderModels>;

/** The first rows of a long list, plus every favorite, custom model and `kept` one further down. */
export const foldProviderModels = (
  rows: ReadonlyArray<ListedModel>,
  kept: ReadonlySet<string>,
): ReadonlyArray<ListedModel> =>
  rows.length <= FOLD_THRESHOLD
    ? rows
    : rows.filter(
        ({ model, group }, index) =>
          index < FOLD_ROWS || group === "favorite" || model.isCustom || kept.has(model.slug),
      );

/** What one press hides or shows: only the models the filter leaves, and only those it changes. */
export function bulkHideModels({ shown, builtIn }: ProviderModelListing) {
  const reported = new Set(builtIn.map(({ slug }) => slug));
  const targets = shown.filter(({ model }) => reported.has(model.slug));
  const visible = targets.filter((row) => !row.hidden);
  const hidden = visible.length > 0;
  return { hidden, slugs: (hidden ? visible : targets).map(({ model }) => model.slug) };
}

/** The order to save with a model moved to `to` within its group, or null when it can't move. */
export function moveProviderModel(
  rows: ReadonlyArray<ListedModel>,
  slug: string,
  to: number | "up" | "down",
): ReadonlyArray<string> | null {
  const from = rows.findIndex(({ model }) => model.slug === slug);
  const group = rows[from]?.group;
  const start = rows.findIndex((row) => row.group === group);
  const target = to === "up" ? from - 1 : to === "down" ? from + 1 : start + to;
  if (from < 0 || target === from || target < 0 || rows[target]?.group !== group) return null;
  const order = rows.map(({ model }) => model.slug);
  order.splice(target, 0, ...order.splice(from, 1));
  return order;
}

/** Whether dragging a shown model could change anything. */
const canReorderModels = (rows: ReadonlyArray<ListedModel>): boolean =>
  rows.some(
    (row) => !row.hidden && rows.some((other) => other !== row && other.group === row.group),
  );

/** "40 models · 3 favorites · 28 hidden" */
export function providerModelCounts(
  models: ReadonlyArray<ServerProviderModel>,
  { favoriteCount, hiddenCount }: ProviderModelListing,
  resolve: M,
): string {
  return [
    msg`${plural(
      { count: models.length },
      {
        one: part`${{ count: models.length }} model`,
        other: part`${{ count: models.length }} models`,
      },
    )}`,
    ...(favoriteCount > 0
      ? [
          msg`${plural(
            { count: favoriteCount },
            {
              one: part`${{ count: favoriteCount }} favorite`,
              other: part`${{ count: favoriteCount }} favorites`,
            },
          )}`,
        ]
      : []),
    ...(hiddenCount > 0
      ? [msg`${plural({ count: hiddenCount }, { other: part`${{ count: hiddenCount }} hidden` })}`]
      : []),
  ]
    .map((text) => resolve(text))
    .join(" · ");
}

type SavedModelLists = Pick<ServerSettings, "favorites" | "providerModelPreferences">;

/** A change to the saved lists, shown at once and until the environment's settings catch up. */
export interface ModelPreferenceWrite {
  readonly patch: ServerSettingsPatch;
  /** The settings as they were when the environment took it, or null while it's on its way. */
  readonly saved: SavedModelLists | null;
}

/** Drops what the settings have shown since. Returns `writes` itself when nothing did. */
export function outstandingModelWrites(
  writes: ReadonlyArray<ModelPreferenceWrite>,
  settings: SavedModelLists,
): ReadonlyArray<ModelPreferenceWrite> {
  const waiting = writes.filter(
    ({ saved }) =>
      saved === null ||
      (saved.favorites === settings.favorites &&
        saved.providerModelPreferences === settings.providerModelPreferences),
  );
  return waiting.length === writes.length ? writes : waiting;
}

/** Notes the reply. A write that failed, with null settings, is dropped: the old lists show again. */
export const settleModelWrite = (
  writes: ReadonlyArray<ModelPreferenceWrite>,
  patch: ServerSettingsPatch,
  saved: SavedModelLists | null,
): ReadonlyArray<ModelPreferenceWrite> =>
  writes.flatMap((write) =>
    write.patch !== patch ? [write] : saved === null ? [] : [{ patch, saved }],
  );

interface ModelFavoriteWrite extends ModelPreferenceWrite {
  readonly environmentId: EnvironmentId;
}

/** The request never left: there was no connection to send it on. */
const wasNeverSent = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure") return false;
  const error = Cause.squash(result.cause);
  return isEnvironmentRpcUnavailable(error) && error.outcomeUnknown !== true;
};

/**
 * An app's star changes from its model pickers. Each shows at once and until the environment's
 * settings report it, and one that fails is taken back. A star made with no connection was never
 * sent, so it waits and is sent on the environment's next session. One lost on its way is not sent
 * again: its outcome is unknown, and the settings that arrive after the reconnect show it.
 */
export function createModelFavoriteWrites() {
  let writes: ReadonlyArray<ModelFavoriteWrite> = [];
  const listeners = new Set<() => void>();
  const set = (next: ReadonlyArray<ModelFavoriteWrite>) => {
    writes = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    read: () => writes,
    /** Shows `patch` and saves it. Resolves to the failure that took it back, or null. */
    save: async <Result extends AtomCommandResult<unknown, unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
      readonly registry: AtomRegistry.AtomRegistry;
      readonly settings: Atom.Atom<SavedModelLists | null>;
      /** The count of sessions the environment has had, as `sessionGenerationAtom` gives it. */
      readonly sessions: Atom.Atom<number>;
      readonly send: (patch: ServerSettingsPatch) => Promise<Result>;
      readonly onSaved?: () => void;
    }) => {
      const { environmentId, patch, registry } = input;
      const current = registry.get(input.settings);
      const write: ModelFavoriteWrite = { environmentId, patch, saved: null };
      const kept = writes.filter(
        (other) =>
          other.environmentId !== environmentId ||
          (current !== null && outstandingModelWrites([other], current).length > 0),
      );
      set([...kept, write]);
      const settle = (saved: SavedModelLists | null) =>
        set(
          writes.flatMap((other) =>
            other !== write ? [other] : saved === null ? [] : [{ ...write, saved }],
          ),
        );
      // The send waits for a session only once it has failed for want of one.
      let waiting = false;
      const stop = registry.subscribe(input.sessions, () => {
        if (!waiting) return;
        waiting = false;
        void attempt();
      });
      const attempt = async (): Promise<Extract<Result, { readonly _tag: "Failure" }> | null> => {
        const session = registry.get(input.sessions);
        const failed = await input.send(patch);
        if (failed._tag === "Success") {
          stop();
          settle(registry.get(input.settings));
          input.onSaved?.();
          return null;
        }
        if (!wasNeverSent(failed)) {
          stop();
          settle(null);
          return failed as Extract<Result, { readonly _tag: "Failure" }>;
        }
        // A session that came up while this one failed is there to send on now.
        if (registry.get(input.sessions) !== session) return attempt();
        waiting = true;
        return null;
      };
      return attempt();
    },
  };
}

/** The saved favorites with the picker's changes that `settings` don't show yet. */
export function shownModelFavorites(
  writes: ReadonlyArray<ModelFavoriteWrite>,
  environmentId: EnvironmentId | null,
  settings: ServerSettings,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences["favorites"] {
  const own = outstandingModelWrites(
    writes.filter((write) => write.environmentId === environmentId),
    settings,
  );
  return resolveModelPreferences(
    own.reduce((applied, { patch }) => applyServerSettingsPatch(applied, patch), settings),
    legacy,
  ).favorites;
}

export interface ProviderModelsInput {
  readonly description: ProviderInstanceDescription;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly writes: ReadonlyArray<ModelPreferenceWrite>;
  /** Favorites an older version of the app kept on the device. */
  readonly legacyFavorites?: ModelPreferences["favorites"] | undefined;
}

/** A provider's models as its page shows them, with what was just changed. */
export function providerModelLists({
  description,
  providers,
  settings,
  writes,
  legacyFavorites,
}: ProviderModelsInput) {
  const { instanceId } = description.row;
  const current = writes.reduce(
    (applied, { patch }) => applyServerSettingsPatch(applied, patch),
    settings,
  );
  const { favorites, providerModelPreferences } = resolveModelPreferences(
    current,
    legacyFavorites === undefined ? {} : { favorites: legacyFavorites },
  );
  const preferences = providerModelPreferences[instanceId];
  const customModels = readInstanceCustomModels(description.instance);
  return {
    customModels,
    favorites,
    models: providerModelsForDisplay(description.provider?.models, customModels),
    hiddenModels: preferences?.hiddenModels ?? [],
    modelOrder: preferences?.modelOrder ?? [],
    // Older mobile builds saved a favorite under an alias of its model.
    favoriteModels: [
      ...new Set(
        favorites
          .filter((favorite) => favorite.provider === instanceId)
          .map((favorite) => resolveModelFavoriteSlug(providers, favorite)),
      ),
    ],
  };
}

/** "12 of 40 shown", for the row that opens the models. */
export function shownModelsLabel({
  models,
  hiddenModels,
}: Pick<ProviderModelLists, "models" | "hiddenModels">): Msg | string {
  const hidden = new Set(hiddenModels);
  const shown = models.filter((model) => model.isCustom || !hidden.has(model.slug)).length;
  return models.length === 0
    ? msg({ context: "a provider's models" })`None yet`
    : msg`${{ shown }} of ${{ total: models.length }} shown`;
}

export const hideModelsPatch = (
  provider: ProviderInstanceId,
  models: ReadonlyArray<string>,
  hidden: boolean,
): ServerSettingsPatch => ({
  setModelsHidden: models.map((model) => ({ provider, model, hidden })),
});

/** Asked before all are hidden: which ones were hidden before isn't kept. */
export const hideAllQuestion = (count: number, environment: string, resolve: M) => ({
  title: resolve(
    msg`${plural(
      { count },
      { one: part`Hide ${{ count }} model?`, other: part`Hide all ${{ count }} models?` },
    )}`,
  ),
  message: resolve(
    msg`They leave the model picker on ${{ environment }}. Which ones you had hidden before isn't kept.`,
  ),
  confirmText: resolve(msg("Hide all")),
});

export const orderModelsPatch = (
  provider: ProviderInstanceId,
  modelOrder: ReadonlyArray<string>,
): ServerSettingsPatch => ({ setProviderModelOrder: { provider, modelOrder } });

export const favoriteModelPatch = (
  settings: Pick<ServerSettings, "favorites">,
  providers: ReadonlyArray<ServerProvider>,
  favorites: ModelPreferences["favorites"],
  provider: ProviderInstanceId,
  model: string,
  favorite: boolean,
): ServerSettingsPatch => ({
  setModelFavorites: modelFavoriteChanges(providers, favorites, { provider, model }, favorite),
  // The first write claims the list, so it takes the ones this device kept along.
  ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
});

/** A removed custom model also leaves the saved order and the favorites that can be changed. */
export function forgetModelPatch(
  settings: Pick<ServerSettings, "favorites">,
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderInstanceId,
  {
    modelOrder,
    favoriteModels,
    favorites,
  }: ProviderModelLists & Pick<ModelPreferences, "favorites">,
  locks: Pick<ProviderModelLocks, "lists" | "favorites">,
  slug: string,
): ServerSettingsPatch | null {
  const ordered = locks.lists === null && modelOrder.includes(slug);
  const starred = locks.favorites === null && favoriteModels.includes(slug);
  if (!ordered && !starred) return null;
  return {
    ...(ordered
      ? orderModelsPatch(
          provider,
          modelOrder.filter((model) => model !== slug),
        )
      : {}),
    ...(starred ? favoriteModelPatch(settings, providers, favorites, provider, slug, false) : {}),
  };
}

/** Why each kind of change is unavailable, or null when it is allowed. */
export function providerModelLocks(input: {
  readonly description: ProviderInstanceDescription;
  readonly policy: ManagedPolicySummary | undefined;
  readonly environment: string;
  /** The session may not change providers. */
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
}) {
  const { description, policy } = input;
  const project = description.enablement.projectScoped
    ? msg("These models apply to the whole environment. Select All projects to change them.")
    : null;
  const managed = (path: string) =>
    policy !== undefined && isManagedSettingPath(policy, path)
      ? msg`Managed by ${{ organization: policy.organization }}.`
      : null;
  const settings = input.canWriteSettings
    ? null
    : msg("This connection lacks permission to change settings on the selected environment.");
  return {
    /** Hiding and ordering. */
    lists: project ?? settings ?? managed(`providerModelPreferences.${description.row.instanceId}`),
    favorites: project ?? settings ?? managed("favorites"),
    customModels:
      project ??
      (input.readOnly
        ? msg`This session can view ${{ environment: input.environment }}'s providers but can't change their settings.`
        : (managed(`providerInstances.${description.row.instanceId}`) ??
          (description.locks?.configKeys.has("customModels") ? description.locks.reason : null))),
  };
}

export type ProviderModelLocks = ReturnType<typeof providerModelLocks>;

/** What the page says under its actions: how the lists are shared, and each reason once. */
export function providerModelsNote(
  locks: ProviderModelLocks,
  driver: string,
  environment: string,
  rows: ReadonlyArray<ListedModel>,
  resolve: M,
): string {
  const reasons = [
    locks.lists,
    locks.favorites,
    ...(supportsCustomModels(driver) ? [locks.customModels] : []),
  ].flatMap((reason) => (reason === null ? [] : [resolve(reason)]));
  return [
    ...(locks.lists === null && canReorderModels(rows)
      ? [resolve(msg("Hold and drag to reorder."))]
      : []),
    ...new Set([resolve(msg`Saved on ${{ environment }} for all your devices.`), ...reasons]),
  ].join("\n");
}

export interface ModelFavoriteMirrorTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly canWriteSettings: boolean;
  /** Favorites an older version of the app kept on the device. Null while they're not read yet. */
  readonly legacyFavorites?: ModelPreferences["favorites"] | null | undefined;
}

/**
 * Builds per-environment patches to mirror a favorite change onto every other writable
 * environment that has the provider instance. An environment that seems to hold the change
 * already is still sent it: its settings can lag behind a mirror on its way, and a skipped
 * unstar would leave that earlier star in place.
 */
export function mirrorModelFavoritePatches(
  sourceEnvironmentId: EnvironmentId,
  changes: ServerSettingsPatch["setModelFavorites"],
  targets: ReadonlyArray<ModelFavoriteMirrorTarget>,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}> {
  if (!changes || changes.length === 0) return [];
  const patches: Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }> = [];
  for (const target of targets) {
    if (target.environmentId === sourceEnvironmentId) continue;
    if (!target.canWriteSettings) continue;
    if (
      target.managedPolicy !== undefined &&
      isManagedSettingPath(target.managedPolicy, "favorites")
    ) {
      continue;
    }
    // A first write claims the list, so older favorites that aren't read yet would be lost.
    if (target.settings.favorites === null && target.legacyFavorites === null) continue;
    const instanceIds = new Set(target.providers.map((provider) => provider.instanceId));
    const relevant = changes.filter((change) => instanceIds.has(change.provider));
    if (relevant.length === 0) continue;

    const legacyFavorites = target.legacyFavorites ?? undefined;
    const currentFavorites = resolveModelPreferences(
      target.settings,
      legacyFavorites === undefined ? {} : { favorites: legacyFavorites },
    ).favorites;
    const expanded = relevant.flatMap((change) =>
      modelFavoriteChanges(
        target.providers,
        currentFavorites,
        { provider: change.provider, model: resolveModelFavoriteSlug(target.providers, change) },
        change.favorite,
      ),
    );

    const deduped = [
      ...new Map(expanded.map((entry) => [`${entry.provider}\0${entry.model}`, entry])).values(),
    ];
    patches.push({
      environmentId: target.environmentId,
      patch: {
        ...(target.settings.favorites === null && legacyFavorites !== undefined
          ? { migrateModelPreferences: { favorites: legacyFavorites } }
          : {}),
        setModelFavorites: deduped,
      },
    });
  }
  return patches;
}

/** Sends a saved favorite change to every other connected writable environment that shares the provider. */
export function mirrorModelFavorites(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly changes: ServerSettingsPatch["setModelFavorites"];
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  readonly readConfig: (
    environmentId: EnvironmentId,
  ) => Pick<ModelFavoriteMirrorTarget, "settings" | "providers" | "managedPolicy"> | null;
  readonly canWriteSettings: (environmentId: EnvironmentId) => boolean;
  readonly legacyFavorites?: ModelPreferences["favorites"] | null | undefined;
  readonly send: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => void;
}): void {
  if (!input.changes || input.changes.length === 0) return;
  // An alias can name another model elsewhere, so the source's own catalog settles what it meant.
  const sourceProviders = input.readConfig(input.sourceEnvironmentId)?.providers ?? [];
  const changes = input.changes.map((change) => ({
    ...change,
    model: resolveModelFavoriteSlug(sourceProviders, change),
  }));
  const targets: ModelFavoriteMirrorTarget[] = [];
  for (const environmentId of input.environmentIds) {
    if (environmentId === input.sourceEnvironmentId) continue;
    if (!input.isConnected(environmentId)) continue;
    const config = input.readConfig(environmentId);
    if (config === null) continue;
    targets.push({
      environmentId,
      settings: config.settings,
      providers: config.providers,
      managedPolicy: config.managedPolicy,
      canWriteSettings: input.canWriteSettings(environmentId),
      legacyFavorites: input.legacyFavorites,
    });
  }
  for (const { environmentId, patch } of mirrorModelFavoritePatches(
    input.sourceEnvironmentId,
    changes,
    targets,
  )) {
    input.send(environmentId, patch);
  }
}
