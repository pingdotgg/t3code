import { type ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts";
import { memo } from "react";
import { CheckIcon, StarIcon } from "lucide-react";
import { getDisplayModelName } from "./providerIconUtils";
import { ComboboxItem } from "../ui/combobox";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Kbd } from "../ui/kbd";
import { cn } from "~/lib/utils";
import { modelPickerModelKey } from "./modelPickerKeys";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const ModelListRow = memo(function ModelListRow(props: {
  index: number;
  slug: string;
  name: string;
  subProvider?: string | undefined;
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  providerDisplayName: string;
  providerAccentColor?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  isFavorite: boolean;
  /** In Favorites every row is starred, so the star shows only on hover. */
  favoriteStarOnHover?: boolean;
  isSelected: boolean;
  /** Marks this instance apart from another of the same provider. */
  showInstanceBadge: boolean;
  showNewBadge?: boolean;
  unavailable?: boolean;
  jumpLabel?: string | null;
  disabledReason?: string | null;
  /** In the stacked picker the rows are roomier and the selected one keeps its star in view. */
  stacked?: boolean;
  onToggleFavorite: (instanceId: ProviderInstanceId, slug: string) => void;
}) {
  const t = useUiTranslation();
  const model = {
    slug: props.slug,
    name: props.name,
    subProvider: props.subProvider,
  };

  const row = (
    <ComboboxItem
      hideIndicator
      selectedFill={false}
      size={props.stacked ? "roomy" : "default"}
      index={props.index}
      value={modelPickerModelKey(props.instanceId, props.slug)}
      disabled={Boolean(props.disabledReason)}
      className={cn(
        "group relative w-full !min-w-0 max-w-full cursor-pointer",
        props.disabledReason &&
          "data-disabled:pointer-events-auto data-disabled:cursor-not-allowed",
      )}
    >
      {/* Keep the brand icon unobscured; multi-instance identity sits cleanly on the trailing rail. */}
      <ProviderInstanceIcon
        driverKind={props.driverKind}
        displayName={props.providerDisplayName}
        accentColor={props.providerAccentColor}
        acpRegistryAgentId={props.acpRegistryAgentId}
        acpRegistryIconUrl={props.acpRegistryIconUrl}
        showBadge={false}
        className="size-4"
        size="compact"
        iconClassName="size-4"
        indicatorBackground="var(--popover)"
      />
      <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <div
          className={cn(
            "min-w-0 truncate text-sm leading-snug",
            props.isSelected && "font-medium text-foreground",
          )}
          // Names the row in full on hover only when it is cut off.
          onPointerEnter={(event) => {
            const name = event.currentTarget;
            name.title = name.scrollWidth > name.clientWidth ? getDisplayModelName(model) : "";
          }}
        >
          {getDisplayModelName(model)}
          {/* The logo is decorative, so name the provider for screen readers. */}
          <span className="sr-only">, {props.providerDisplayName}</span>
        </div>
        {props.subProvider ? (
          <span className="min-w-0 shrink truncate text-xs text-muted-foreground/70">
            {props.subProvider}
          </span>
        ) : null}
        {props.showNewBadge ? (
          <span
            className="shrink-0 rounded border border-update/35 bg-update/15 px-0.5 py-px text-3xs font-bold uppercase leading-none tracking-wide text-update-foreground"
            aria-label={t("New model")}
          >
            {t("New")}
          </span>
        ) : null}
        {props.unavailable ? (
          <Badge variant="outline" size="sm">
            {t("Unavailable")}
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {props.showInstanceBadge ? (
          <span className="max-w-24 truncate text-xs text-muted-foreground/75">
            {props.providerDisplayName}
          </span>
        ) : null}
        <span className="flex size-4 shrink-0 items-center justify-center">
          {props.isSelected ? (
            <CheckIcon className="size-3.5 text-primary" aria-hidden="true" />
          ) : null}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleFavorite(props.instanceId, props.slug);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") event.stopPropagation();
              }}
              disabled={Boolean(props.disabledReason)}
              aria-label={t(props.isFavorite ? "Remove from favorites" : "Add to favorites")}
            >
              <StarIcon
                className={cn(
                  "size-3.5 sm:size-3",
                  props.isFavorite && "fill-current text-warning",
                  (!props.isFavorite || props.favoriteStarOnHover) &&
                    "opacity-0 group-hover:opacity-100 group-data-highlighted:opacity-100 in-[button:focus-visible]:opacity-100 pointer-coarse:opacity-100",
                )}
              />
            </Button>
          }
          label={t(props.isFavorite ? "Remove from favorites" : "Add to favorites")}
          side="top"
          align="center"
        />
        {props.jumpLabel ? <Kbd variant="subtle">{props.jumpLabel}</Kbd> : null}
      </div>
    </ComboboxItem>
  );

  if (!props.disabledReason) {
    return row;
  }

  return (
    <SharedTooltipTrigger
      render={row}
      label={props.disabledReason}
      side="left"
      align="center"
      disabled={false}
    />
  );
});
