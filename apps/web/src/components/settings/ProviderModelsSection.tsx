import { ArrowDownIcon, ArrowUpIcon, MoreVertical, PlusIcon, StarIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { memo, useEffect, useId, useRef, useState } from "react";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  customModelPlaceholder,
  customModelSlugProblem,
  supportsCustomModels,
} from "@t3tools/client-runtime/custom-model-editor";
import {
  bulkHideModels,
  describeModelCapabilities,
  foldProviderModels,
  type ListedModel,
  listProviderModels,
  moveProviderModel,
  providerModelCounts,
} from "@t3tools/client-runtime/provider-models";
import type { CustomModelDefinition } from "@t3tools/shared/model";

import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { CustomModelEditor } from "./CustomModelEditor";
import { SettingsSection } from "./settingsLayout";

const UNDO_TOAST_MS = 10_000;
const NO_SLUGS: ReadonlySet<string> = new Set();

interface ProviderModelsSectionProps {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly canManageCustomModels: boolean;
  readonly canWritePreferences?: boolean;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  /** Resolves true once the custom models are saved. */
  readonly onChange: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>;
  /** May resolve false when the change was not saved, so no success is announced. */
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void | Promise<boolean>;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
}

export function ProviderModelsSection({
  instanceId,
  driverKind,
  models,
  customModels,
  canManageCustomModels,
  canWritePreferences = true,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onChange,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
}: ProviderModelsSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const [input, setInput] = useState("");
  const [isAdding, setIsAdding] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const addAttemptRef = useRef(0);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const inputId = useId();
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const editAttemptRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollToSlugRef = useRef<string | null>(null);
  const addFormRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [isBulkSaving, setIsBulkSaving] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // A row that was just moved or unstarred stays on screen even if it lands below the fold.
  const [keptSlugs, setKeptSlugs] = useState(NO_SLUGS);
  // A row toggled on its own keeps its placement until a bulk toggle or remount regroups the list.
  const [heldPlacements, setHeldPlacements] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const listing = listProviderModels(
    { models, hiddenModels, favoriteModels, modelOrder },
    heldPlacements,
    filter,
  );
  const {
    rows,
    shown,
    favoriteCount,
    flagMissingReasoning,
    filterable: showFilter,
    filtering: isFiltering,
  } = listing;
  const bulk = bulkHideModels(listing);
  const folded = foldProviderModels(shown, keptSlugs);
  const canFold = folded.length < shown.length;
  const visibleRows = showAll ? shown : folded;
  const positions = new Map(rows.map((row, index) => [row, index]));

  // An added model lands in a later commit, so each commit looks for the pending row.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the pending model's DOM row into view once a later commit renders it
  useEffect(() => {
    const slug = scrollToSlugRef.current;
    if (slug === null) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-model-slug="${CSS.escape(slug)}"]`,
    );
    if (!row) return;
    scrollToSlugRef.current = null;
    row.scrollIntoView({ block: "nearest" });
  });

  // Not from the listing: the editor's option-array cache needs it derived after the effect.
  const builtInModels = models.filter((model) => !model.isCustom);
  const isListed = (slug: string) => builtInModels.some((model) => model.slug === slug);
  const canAddModels = canManageCustomModels && supportsCustomModels(driverKind);

  const keepOnScreen = (slug: string) =>
    setKeptSlugs((current) => (current.has(slug) ? current : new Set(current).add(slug)));

  const closeAdd = () => {
    if (addFormRef.current?.contains(document.activeElement)) {
      addButtonRef.current?.focus({ preventScroll: true });
    }
    setInput("");
    setError(null);
    setIsAdding(false);
  };

  const handleAdd = async () => {
    if (!canAddModels || isSaving) return;
    const normalized = input.trim();
    const problem = customModelSlugProblem(normalized, models, customModels, m);
    if (problem !== null) {
      setError(problem);
      return;
    }

    addAttemptRef.current += 1;
    const attempt = addAttemptRef.current;
    setIsSaving(true);
    const saved = await onChange([
      ...customModels,
      { slug: normalized, name: normalized, capabilities: null },
    ]);
    setIsSaving(false);
    // Cancel bumps the attempt, so a late save cannot close the draft opened after it.
    if (!saved || attempt !== addAttemptRef.current) return;
    scrollToSlugRef.current = normalized;
    setFilter("");
    closeAdd();
  };

  const cancelAdd = () => {
    addAttemptRef.current += 1;
    closeAdd();
  };

  // Stable because both run after an await and must act on the lists as they are by then.
  const forgetModel = useStableCallback((slug: string) => {
    // A model the provider lists outlives its custom entry, so its preferences stay.
    if (!canWritePreferences || isListed(slug)) return;
    if (modelOrder.includes(slug)) {
      onModelOrderChange(modelOrder.filter((model) => model !== slug));
    }
    if (favoriteModels.includes(slug)) {
      onFavoriteModelsChange(favoriteModels.filter((model) => model !== slug));
    }
  });
  const removeModel = useStableCallback(async (slug: string, warned: boolean) => {
    if (!canManageCustomModels) return;
    if (editingSlug === slug) {
      editAttemptRef.current += 1;
      setEditingSlug(null);
    }
    const saved = await onChange(customModels.filter((entry) => entry.slug !== slug));
    if (saved && warned) forgetModel(slug);
  });

  const handleRemove = async (slug: string) => {
    const name = customModels.find((entry) => entry.slug === slug)?.name ?? slug;
    const question = gt`Remove ${{ name }}?`;
    const consequence = gt`This also removes its options, favorite and place in the list.`;
    const warned = !isListed(slug);
    const message = warned ? `${question}\n${consequence}` : question;
    const confirmed = await ensureLocalApi().dialogs.confirm(message, {
      variant: "destructive",
    });
    if (confirmed) await removeModel(slug, warned);
  };

  const handleBulk = async () => {
    const { hidden, slugs } = bulk;
    const changed = new Set(slugs);
    const count = slugs.length;
    setHeldPlacements(new Map());
    setIsBulkSaving(true);
    const saved = await onHiddenModelsChange(
      hidden ? [...hiddenModels, ...slugs] : hiddenModels.filter((model) => !changed.has(model)),
      slugs,
    );
    setIsBulkSaving(false);
    if (saved === false) return;
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: hidden
          ? gt`${plural({ count }, { one: part`${{ count }} model hidden from the model picker`, other: part`${{ count }} models hidden from the model picker` })}`
          : gt`${plural({ count }, { one: part`${{ count }} model shown in the model picker`, other: part`${{ count }} models shown in the model picker` })}`,
        timeout: UNDO_TOAST_MS,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            toastManager.close(toastId);
            void onHiddenModelsChange(hiddenModels, slugs);
          },
        },
      }),
    );
  };

  const handleSaveEdit = async (next: CustomModelDefinition) => {
    if (!canManageCustomModels) return;
    const attempt = ++editAttemptRef.current;
    const saved = await onChange(
      customModels.map((entry) => (entry.slug === next.slug ? next : entry)),
    );
    if (saved && attempt === editAttemptRef.current) setEditingSlug(null);
  };

  const setHidden = (slug: string, hidden: boolean) => {
    const wasHidden = hiddenModels.includes(slug);
    if (!canWritePreferences || hidden === wasHidden) return;
    setHeldPlacements((current) =>
      current.has(slug) ? current : new Map(current).set(slug, wasHidden),
    );
    onHiddenModelsChange(
      hidden ? [...hiddenModels, slug] : hiddenModels.filter((model) => model !== slug),
      [slug],
    );
  };

  const handleToggleFavorite = (slug: string) => {
    if (!canWritePreferences) return;
    keepOnScreen(slug);
    onToggleFavorite(slug);
  };

  const handleMove = (slug: string, direction: -1 | 1) => {
    if (!canWritePreferences) return;
    const next = moveProviderModel(rows, slug, direction === -1 ? "up" : "down");
    if (next === null) return;
    keepOnScreen(slug);
    onModelOrderChange(next);
  };

  const handleToggleEdit = useStableCallback((slug: string) => {
    if (!canManageCustomModels) return;
    editAttemptRef.current += 1;
    setEditingSlug((current) => (current === slug ? null : slug));
  });
  const rowHandlers = {
    onToggleFavorite: useStableCallback(handleToggleFavorite),
    onMove: useStableCallback(handleMove),
    onSetHidden: useStableCallback(setHidden),
    onToggleEdit: handleToggleEdit,
    onRemove: useStableCallback(handleRemove),
  };

  const count = bulk.slugs.length;
  const bulkLabel = isFiltering
    ? bulk.hidden
      ? gt`${plural({ count }, { one: part`Hide ${{ count }} match`, other: part`Hide ${{ count }} matches` })}`
      : gt`${plural({ count }, { one: part`Show ${{ count }} match`, other: part`Show ${{ count }} matches` })}`
    : bulk.hidden
      ? gt`Hide all`
      : gt`Show all`;

  const groupLabel = (group: ListedModel["group"] | undefined) =>
    group === "hidden"
      ? gt`Hidden from picker`
      : favoriteCount === 0
        ? null
        : group === "favorite"
          ? gt`Favorites`
          : gt({ context: "group of all visible models" })`All`;

  const bulkButton =
    canWritePreferences && builtInModels.length > 1 && count > 0 ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={isBulkSaving}
        onClick={() => void handleBulk()}
      >
        {isBulkSaving ? <Spinner aria-hidden /> : null}
        {bulkLabel}
      </Button>
    ) : null;

  return (
    <SettingsSection
      title={gt`Models`}
      description={
        rows.length === 0 ? (
          <T>No models yet. They appear here once this provider is set up.</T>
        ) : !canWritePreferences ? (
          <T>This connection lacks permission to change settings on the selected environment.</T>
        ) : builtInModels.length > 0 ? (
          <T>Turn a model off to hide it from the model picker.</T>
        ) : null
      }
      headerAction={
        <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
          {showFilter ? null : bulkButton}
          {canAddModels ? (
            <Button
              ref={addButtonRef}
              type="button"
              size="xs-multiline"
              variant="outline"
              className="max-w-full"
              aria-expanded={isAdding}
              onClick={() => {
                if (isAdding) addFormRef.current?.querySelector("input")?.focus();
                else setIsAdding(true);
              }}
            >
              <PlusIcon />
              <T>Add custom model</T>
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="@container/models flex flex-col gap-2 px-3 pb-3 sm:px-4">
        {canAddModels && isAdding ? (
          <div
            ref={addFormRef}
            className="flex flex-col gap-3 rounded-md border border-border bg-muted/20 p-3"
          >
            <div className="flex flex-col gap-1">
              <label htmlFor={inputId} className="text-xs text-muted-foreground">
                <T>Model ID</T>
              </label>
              <Input
                id={inputId}
                aria-invalid={error !== null}
                aria-describedby={error ? errorId : undefined}
                size="sm"
                className="@min-[32rem]/models:w-96"
                autoFocus
                readOnly={isSaving}
                value={input}
                onChange={(event) => {
                  setInput(event.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelAdd();
                    return;
                  }
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  void handleAdd();
                }}
                placeholder={customModelPlaceholder(driverKind)}
                spellCheck={false}
              />
              {error ? (
                <p id={errorId} role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
            <div className="flex gap-2">
              <Button size="sm" disabled={isSaving} onClick={() => void handleAdd()}>
                {isSaving ? <Spinner aria-hidden /> : null}
                {gt({ context: "verb, adds a custom model" })`Add`}
              </Button>
              <Button size="sm" variant="ghost" onClick={cancelAdd}>
                <T>Cancel</T>
              </Button>
            </div>
          </div>
        ) : null}

        {showFilter ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full @min-[28rem]/models:w-56">
              <Input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  if (!filter && !event.repeat) return;
                  event.stopPropagation();
                  setFilter("");
                }}
                placeholder={gt`Filter models`}
                size="sm"
                spellCheck={false}
                aria-label={gt`Filter models`}
              />
            </div>
            <span className="text-xs text-muted-foreground">
              {providerModelCounts(models, listing, m)}
            </span>
            {bulkButton ? <div className="ms-auto flex">{bulkButton}</div> : null}
          </div>
        ) : null}

        {isFiltering && shown.length === 0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-muted-foreground">
              <T>No models match.</T>
            </p>
            <Button size="sm" variant="outline" onClick={() => setFilter("")}>
              <T>Clear filter</T>
            </Button>
          </div>
        ) : null}

        <div ref={listRef} className="-mx-2">
          {visibleRows.map((row, index) => {
            const { model, group } = row;
            const position = positions.get(row) ?? -1;
            const label =
              index === 0 || visibleRows[index - 1]?.group !== group ? groupLabel(group) : null;
            const editingEntry =
              canManageCustomModels && editingSlug === model.slug
                ? customModels.find((entry) => entry.slug === model.slug)
                : undefined;
            return (
              <div key={`${instanceId}:${model.slug}`}>
                {label === null ? null : (
                  <div
                    className={cn(
                      "px-2 pb-1 text-xs text-muted-foreground",
                      index === 0 ? "pt-1" : "pt-4",
                    )}
                  >
                    {label}
                  </div>
                )}
                <ProviderModelRow
                  model={model}
                  hasCustomEntry={customModels.some((entry) => entry.slug === model.slug)}
                  isHidden={row.hidden}
                  isFavorite={group === "favorite"}
                  canMoveUp={rows[position - 1]?.group === group}
                  canMoveDown={rows[position + 1]?.group === group}
                  canReorder={canWritePreferences && !isFiltering}
                  hasMenuColumn={customModels.length > 0}
                  flagMissingReasoning={flagMissingReasoning}
                  canWritePreferences={canWritePreferences}
                  canManageCustomModels={canManageCustomModels}
                  {...rowHandlers}
                />
                {editingEntry ? (
                  <CustomModelEditor
                    instanceId={instanceId}
                    driverKind={driverKind}
                    entry={editingEntry}
                    builtInModels={builtInModels}
                    onSave={handleSaveEdit}
                    onDraftChange={() => {
                      editAttemptRef.current += 1;
                    }}
                    onCancel={() => {
                      editAttemptRef.current += 1;
                      setEditingSlug(null);
                    }}
                  />
                ) : null}
              </div>
            );
          })}
        </div>

        {canFold ? (
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll
              ? gt`Show less`
              : isFiltering
                ? gt`Show all ${{ count: shown.length }} matches`
                : gt`Show all ${{ count: shown.length }} models`}
          </Button>
        ) : null}
      </div>
    </SettingsSection>
  );
}

/** Whether the ID only repeats the name: "Claude Opus 5.6" and "claude-opus-5-6". */
function slugRepeatsName({ name, slug }: ServerProviderModel) {
  const fold = (text: string) => text.toLowerCase().replaceAll(/[\s._-]+/g, "-");
  return fold(name) === fold(slug);
}

const REVEALED_ON_ROW =
  "opacity-0 group-hover/model:opacity-100 group-has-[:focus-visible]/model:opacity-100 pointer-coarse:opacity-100";

const ProviderModelRow = memo(function ProviderModelRow({
  model,
  hasCustomEntry,
  isHidden,
  isFavorite,
  canMoveUp,
  canMoveDown,
  canReorder,
  hasMenuColumn,
  flagMissingReasoning,
  canWritePreferences,
  canManageCustomModels,
  onToggleFavorite,
  onMove,
  onSetHidden,
  onToggleEdit,
  onRemove,
}: {
  readonly model: ServerProviderModel;
  readonly hasCustomEntry: boolean;
  readonly isHidden: boolean;
  readonly isFavorite: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canReorder: boolean;
  /** Another row has a menu, so this one keeps the space and the columns line up. */
  readonly hasMenuColumn: boolean;
  readonly flagMissingReasoning: boolean;
  readonly canWritePreferences: boolean;
  readonly canManageCustomModels: boolean;
  readonly onToggleFavorite: (slug: string) => void;
  readonly onMove: (slug: string, direction: -1 | 1) => void;
  readonly onSetHidden: (slug: string, hidden: boolean) => void;
  readonly onToggleEdit: (slug: string) => void;
  readonly onRemove: (slug: string) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const capLabels = describeModelCapabilities(model, flagMissingReasoning, m);
  const pickerTooltip = model.isCustom
    ? gt`Custom models are always shown in the picker`
    : isHidden
      ? gt`Hidden from picker`
      : gt`Shown in picker`;

  return (
    <div
      data-model-slug={model.slug}
      className="group/model flex min-h-8 items-center gap-1 @min-[28rem]/models:gap-2 rounded-md px-2 py-0.5 transition-colors hover:bg-muted/30 pointer-coarse:min-h-11"
    >
      <SharedTooltipTrigger
        render={
          <span
            tabIndex={0}
            className="flex min-w-0 flex-1 flex-col rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[28rem]/models:flex-row @min-[28rem]/models:items-baseline @min-[28rem]/models:gap-2"
          />
        }
        label={<span className="select-all">{model.slug}</span>}
        variant="code"
        align="start"
        selectable
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span
            dir="auto"
            className={cn(
              "text-sm [overflow-wrap:anywhere] @min-[28rem]/models:truncate",
              isHidden ? "text-muted-foreground" : "text-foreground/90",
            )}
          >
            {model.name}
          </span>
          {hasCustomEntry ? (
            <span className="shrink-0 text-xs text-muted-foreground">
              {gt({ context: "badge, user-added model" })`custom`}
            </span>
          ) : null}
        </span>
        {/* A narrow row wraps the slug. A wide one cuts it before the name: the tooltip has it. */}
        {slugRepeatsName(model) ? null : (
          <code className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere] @min-[28rem]/models:shrink-99 @min-[28rem]/models:truncate">
            {model.slug}
          </code>
        )}
        {capLabels.length > 0 ? (
          <span className="hidden shrink-0 text-xs text-muted-foreground @min-[28rem]/models:inline">
            {capLabels.join(" · ")}
          </span>
        ) : null}
      </SharedTooltipTrigger>
      {canReorder ? (
        <span className={cn("flex shrink-0", isHidden ? "invisible" : REVEALED_ON_ROW)}>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canMoveUp}
                onClick={() => onMove(model.slug, -1)}
                aria-label={gt`Move ${{ name: model.name }} up`}
              />
            }
            label={gt`Move up`}
          >
            <ArrowUpIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canMoveDown}
                onClick={() => onMove(model.slug, 1)}
                aria-label={gt`Move ${{ name: model.name }} down`}
              />
            }
            label={gt`Move down`}
          >
            <ArrowDownIcon />
          </SharedTooltipTrigger>
        </span>
      ) : null}
      {hasCustomEntry && canManageCustomModels ? (
        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`More actions for ${{ name: model.name }}`}
                  />
                }
              />
            }
            label={gt`More actions`}
          >
            <MoreVertical />
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => onToggleEdit(model.slug)}>
              <T>Edit name and options</T>
            </MenuItem>
            <MenuItem variant="destructive" onClick={() => void onRemove(model.slug)}>
              {gt({ context: "verb, removes a custom model" })`Remove`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : hasMenuColumn && canManageCustomModels ? (
        <span aria-hidden className="hidden size-8 shrink-0 sm:size-7 @min-[28rem]/models:block" />
      ) : null}
      <span
        className={cn(
          "flex shrink-0",
          !isFavorite && (canWritePreferences ? REVEALED_ON_ROW : "invisible"),
        )}
      >
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              disabled={!canWritePreferences}
              onClick={() => onToggleFavorite(model.slug)}
              aria-label={
                isFavorite
                  ? gt`Remove ${{ name: model.name }} from favorites`
                  : gt`Add ${{ name: model.name }} to favorites`
              }
            />
          }
          label={isFavorite ? gt`Remove from favorites` : gt`Add to favorites`}
        >
          <StarIcon className={cn(isFavorite && "fill-current text-warning")} />
        </SharedTooltipTrigger>
      </span>
      {/* Disabled switches receive no pointer events; wrap the tooltip trigger. */}
      <SharedTooltipTrigger
        render={<span className="flex shrink-0 items-center" />}
        label={pickerTooltip}
      >
        <Switch
          size="sm"
          checked={!isHidden}
          disabled={!canWritePreferences || model.isCustom}
          onCheckedChange={(checked) => onSetHidden(model.slug, !checked)}
          aria-label={gt`Show ${{ name: model.name }} in the model picker`}
        />
      </SharedTooltipTrigger>
    </div>
  );
});
