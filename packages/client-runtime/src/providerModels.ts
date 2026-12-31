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
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, type Msg, msg, part, plural } from "gt-i18n";

import { readInstanceCustomModels, supportsCustomModels } from "./customModelEditor.ts";
import { sortModelsForProviderInstance } from "./modelOrdering.ts";
import { isReasoningControl } from "./modelTraits.ts";
import type { ProviderInstanceDescription } from "./providerInstanceSettings.ts";
import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";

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
  /** A star no connection took. It was never sent, and goes out once when the environment connects. */
  readonly unsent?: true;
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

const appliedModelWrites = new WeakMap<
  ServerSettings,
  { readonly writes: ReadonlyArray<ModelPreferenceWrite>; readonly applied: ServerSettings }
>();

/** The settings with the writes they do not show yet. Returns `settings` itself when none is left. */
export function applyModelWrites(
  settings: ServerSettings,
  writes: ReadonlyArray<ModelPreferenceWrite>,
): ServerSettings {
  if (writes.length === 0) return settings;
  // A picker renders far more often than its settings or writes change.
  const cached = appliedModelWrites.get(settings);
  if (cached?.writes === writes) return cached.applied;
  const applied = outstandingModelWrites(writes, settings).reduce(
    (current, { patch }) => applyServerSettingsPatch(current, patch),
    settings,
  );
  appliedModelWrites.set(settings, { writes, applied });
  return applied;
}

/** An environment's writes from its model pickers, shared so each of them shows a star at once. */
export const modelPickerWritesAtom = Atom.family((environmentId: string) =>
  Atom.make<ReadonlyArray<ModelPreferenceWrite>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`environment-data:model-picker-writes:${environmentId}`),
  ),
);

type FavoriteChange = NonNullable<ServerSettingsPatch["setModelFavorites"]>[number];
const favoriteChangeKey = ({ provider, model }: FavoriteChange) =>
  JSON.stringify([provider, model]);

/** Whether the patch only stars and unstars, and the settings already hold each of its choices. */
function showsFavoriteChanges(settings: SavedModelLists, patch: ServerSettingsPatch): boolean {
  const { favorites } = settings;
  const { setModelFavorites, migrateModelPreferences: _migration, ...others } = patch;
  return (
    setModelFavorites !== undefined &&
    favorites !== null &&
    Object.keys(others).length === 0 &&
    setModelFavorites.every(
      (change) =>
        favorites.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        ) === change.favorite,
    )
  );
}

type ModelWriteResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
  | undefined;

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The environment had no connection, so the write never left this device. */
export function isModelWriteUnsent(result: ModelWriteResult): boolean {
  if (result?._tag !== "Failure") return false;
  const error = Cause.squash(result.cause);
  return isUnavailable(error) && error.outcomeUnknown !== true;
}

export interface ModelWriteTarget<A extends ModelWriteResult> {
  readonly environmentId: string;
  /** Watched only while a star waits for the environment to connect. */
  readonly connection: Atom.Atom<AsyncResult.AsyncResult<{ readonly phase: string }, unknown>>;
  readonly readSettings: () => SavedModelLists | null | undefined;
  readonly send: (patch: ServerSettingsPatch) => Promise<A>;
}

/**
 * The writes without the earlier choices `patch` made again: once the environment took a newer
 * choice for a model, an older one must not show over settings that have not caught up.
 */
function withoutSupersededStars(
  writes: ReadonlyArray<ModelPreferenceWrite>,
  patch: ServerSettingsPatch,
): ReadonlyArray<ModelPreferenceWrite> {
  const newer = new Set((patch.setModelFavorites ?? []).map(favoriteChangeKey));
  const index = writes.findIndex((write) => write.patch === patch);
  if (newer.size === 0 || index <= 0) return writes;
  return writes.flatMap((write, position): ModelPreferenceWrite[] => {
    const stars = write.patch.setModelFavorites;
    // One still on its way is matched by its patch when it settles, so it stays as it is. The
    // environment answers in order, so none is on its way ahead of an answered one.
    if (position >= index || stars === undefined || (write.saved === null && !write.unsent)) {
      return [write];
    }
    const kept = stars.filter((change) => !newer.has(favoriteChangeKey(change)));
    if (kept.length === stars.length) return [write];
    const {
      setModelFavorites: _stars,
      migrateModelPreferences: _migration,
      ...others
    } = write.patch;
    return kept.length === 0 && Object.keys(others).length === 0
      ? []
      : [{ ...write, patch: { ...write.patch, setModelFavorites: kept } }];
  });
}

const settleShownWrite = <A extends ModelWriteResult>(
  registry: AtomRegistry.AtomRegistry,
  target: ModelWriteTarget<A>,
  patch: ServerSettingsPatch,
  result: ModelWriteResult,
) => {
  const writes = modelPickerWritesAtom(target.environmentId);
  const settings = target.readSettings() ?? null;
  const saved = result?._tag === "Success";
  registry.set(
    writes,
    settleModelWrite(
      saved ? withoutSupersededStars(registry.get(writes), patch) : registry.get(writes),
      patch,
      // Settings that already show it need no stand-in.
      saved && settings !== null && !showsFavoriteChanges(settings, patch) ? settings : null,
    ),
  );
};

const waitingForConnection = new WeakMap<AtomRegistry.AtomRegistry, Set<string>>();

/**
 * Sends the stars that never left the device once the environment connects: the latest choice per
 * model, in one request, without the ones its settings already hold. A request that may have
 * reached the server is never sent again.
 */
function sendUnsentOnConnect<A extends ModelWriteResult>(
  registry: AtomRegistry.AtomRegistry,
  target: ModelWriteTarget<A>,
): void {
  let waiting = waitingForConnection.get(registry);
  if (waiting === undefined) waitingForConnection.set(registry, (waiting = new Set()));
  if (waiting.has(target.environmentId)) return;
  waiting.add(target.environmentId);
  const writes = modelPickerWritesAtom(target.environmentId);
  let sending = false;
  const attempt = async (connection: Atom.Type<ModelWriteTarget<A>["connection"]>) => {
    if (sending || !AsyncResult.isSuccess(connection) || connection.value.phase !== "connected") {
      return;
    }
    const unsent = registry.get(writes).filter((write) => write.unsent);
    const settings = target.readSettings();
    const changes = new Map<string, FavoriteChange>();
    for (const { patch } of unsent) {
      for (const change of patch.setModelFavorites ?? []) {
        changes.set(favoriteChangeKey(change), change);
      }
    }
    const migration = unsent.find(({ patch }) => patch.migrateModelPreferences)?.patch
      .migrateModelPreferences;
    // What the environment's settings hold by now needs no request.
    const open = [...changes.values()].filter(
      (change) =>
        settings == null || !showsFavoriteChanges(settings, { setModelFavorites: [change] }),
    );
    const patch: ServerSettingsPatch = {
      ...(migration !== undefined && settings?.favorites == null
        ? { migrateModelPreferences: migration }
        : {}),
      setModelFavorites: open,
    };
    const held = open.length === 0;
    registry.set(writes, [
      ...registry.get(writes).filter((write) => !write.unsent),
      ...(held ? [] : [{ patch, saved: null }]),
    ]);
    if (!held) {
      sending = true;
      const result = await target.send(patch);
      sending = false;
      if (isModelWriteUnsent(result)) {
        registry.set(
          writes,
          registry
            .get(writes)
            .map((write) => (write.patch === patch ? { ...write, unsent: true as const } : write)),
        );
      } else {
        settleShownWrite(registry, target, patch, result);
      }
    }
    if (registry.get(writes).some((write) => write.unsent)) return;
    stop();
    waiting.delete(target.environmentId);
  };
  const stop = registry.subscribe(target.connection, (connection) => void attempt(connection));
  void attempt(registry.get(target.connection));
}

/**
 * Shows `patch` while it is sent, then until the settings catch up. A refused or failed one is
 * taken back. A star the environment had no connection for stays and is sent when it connects.
 */
export async function showModelWrite<A extends ModelWriteResult>(
  registry: AtomRegistry.AtomRegistry,
  target: ModelWriteTarget<A>,
  patch: ServerSettingsPatch,
): Promise<A> {
  const writes = modelPickerWritesAtom(target.environmentId);
  const settings = target.readSettings();
  registry.set(writes, [
    ...(settings ? outstandingModelWrites(registry.get(writes), settings) : registry.get(writes)),
    { patch, saved: null },
  ]);
  let result: A | undefined;
  try {
    result = await target.send(patch);
    return result;
  } finally {
    const stars = patch.setModelFavorites;
    if (stars !== undefined && isModelWriteUnsent(result)) {
      // Only the latest unsent choice for a model is kept.
      const replaced = new Set(stars.map(favoriteChangeKey));
      registry.set(
        writes,
        registry
          .get(writes)
          .flatMap((write): ModelPreferenceWrite[] =>
            write.patch === patch
              ? [{ patch, saved: null, unsent: true }]
              : write.unsent === true &&
                  (write.patch.setModelFavorites ?? []).every((change) =>
                    replaced.has(favoriteChangeKey(change)),
                  )
                ? []
                : [write],
          ),
      );
      sendUnsentOnConnect(registry, target);
    } else {
      settleShownWrite(registry, target, patch, result);
    }
  }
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
  const { favorites, providerModelPreferences } = resolveModelPreferences(
    applyModelWrites(settings, writes),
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
