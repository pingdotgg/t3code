import { msg, T, useGT } from "gt-react";
import { canonicalJson, propertyQueryType, unqueryableReason } from "@t2code/client-runtime/spaces";
import {
  SPACE_GROUPABLE_TYPES,
  type SpaceDatabaseProperty,
  type SpaceKnownGroup,
  type SpaceKnownGroupBy,
  type SpaceKnownGroupKey,
} from "@t2code/contracts/spaces";
import { Trash2Icon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { PropertyPicker } from "../primitives/PropertyPicker";
import { DebouncedInput } from "./DebouncedInput";
import { defaultGroupBy, groupByChoices, isRangeBy, listedBuckets } from "./groupOptions";
import { OptionSelect } from "./OptionSelect";
import { useViewControls } from "./useViewControls";

const ORDERS = [
  { value: "ascending", label: msg("Ascending") },
  { value: "descending", label: msg("Descending") },
  { value: "manual", label: msg("Manual") },
] as const;

const finite = (text: string) =>
  text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : null;

export function GroupPopover() {
  const gt = useGT();

  const { known, columns, canEditView, actions } = useViewControls();
  const group = known?.group ?? null;
  const groupProperty = group === null ? null : group.property;
  const column = columns.find((entry) => entry.property.id === groupProperty);
  const groupedKnown = column?.known ?? null;
  const subGroupId = known?.subGroup?.property;
  const isGroupable = (property: SpaceDatabaseProperty) =>
    (SPACE_GROUPABLE_TYPES as ReadonlyArray<string>).includes(propertyQueryType(property) ?? "");
  const groupable = columns
    .map((entry) => entry.property)
    .filter(
      (property) =>
        (isGroupable(property) || unqueryableReason(property) !== undefined) &&
        property.id !== subGroupId,
    );
  const typeOf = (id: string) => {
    const property = groupable.find((entry) => entry.id === id);
    return property === undefined ? "" : (propertyQueryType(property) ?? "");
  };
  const groupedType = groupProperty === null ? "" : typeOf(groupProperty);
  const commit = (next: SpaceKnownGroup) => actions.editView({ group: next });
  /** Changing the grouping invalidates presentation keyed to the old buckets. */
  const withBy = (current: SpaceKnownGroup, by: SpaceKnownGroupBy | undefined): SpaceKnownGroup => {
    const { order: _order, hidden: _hidden, collapsed: _collapsed, by: _by, ...rest } = current;
    return { ...rest, ...(by === undefined ? {} : { by }) };
  };
  const choices = groupByChoices(groupedType);
  const buckets =
    groupedKnown === null
      ? null
      : listedBuckets(groupedKnown, group === null ? undefined : group.by, groupedType);
  const hidden = group === null ? [] : (group.hidden ?? []);
  const isHidden = (key: SpaceKnownGroupKey) =>
    hidden.some((entry) => canonicalJson(entry) === canonicalJson(key));
  const range = group !== null && isRangeBy(group.by) ? group.by.range : null;
  return (
    <div className="w-72 max-w-[calc(100vw-2rem)] space-y-2">
      <div className="space-y-1">
        <span className="text-xs text-muted-foreground">
          <T>Group by</T>
        </span>
        <PropertyPicker
          label={gt`Group property`}
          placeholder={gt`None`}
          properties={groupable}
          disabledReason={unqueryableReason}
          value={groupProperty}
          disabled={!canEditView}
          onChange={(property) => {
            if (property === group?.property) return;
            const by = defaultGroupBy(typeOf(property));
            commit({ property, ...(by === undefined ? {} : { by }) });
          }}
        />
      </div>
      {group === null ? null : (
        <>
          {choices.length > 0 ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                <T>Group by variant</T>
              </span>
              <OptionSelect
                label={gt`Grouping`}
                disabled={!canEditView}
                value={choices.find((choice) => choice.by === group.by)?.id ?? null}
                choices={choices.map((choice) => ({ value: choice.id, label: choice.label }))}
                onChange={(id) => {
                  const choice = choices.find((entry) => entry.id === id);
                  if (choice !== undefined) commit(withBy(group, choice.by));
                }}
              />
            </div>
          ) : null}
          {range === null ? null : (
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                <T>Start</T>
                <DebouncedInput
                  type="number"
                  label={gt`Range start`}
                  disabled={!canEditView}
                  value={String(range.start)}
                  onCommit={(text) => {
                    const start = finite(text);
                    if (start !== null) commit(withBy(group, { range: { ...range, start } }));
                  }}
                />
              </label>
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                <T>Size</T>
                <DebouncedInput
                  type="number"
                  label={gt`Range size`}
                  disabled={!canEditView}
                  value={String(range.size)}
                  onCommit={(text) => {
                    const size = finite(text);
                    if (size !== null && size > 0)
                      commit(withBy(group, { range: { ...range, size } }));
                  }}
                />
              </label>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              <T>Order</T>
            </span>
            <OptionSelect
              label={gt`Group order`}
              disabled={!canEditView}
              value={group.sort ?? "ascending"}
              choices={ORDERS}
              onChange={(sort) => commit({ ...group, sort })}
            />
          </div>
          <label className="flex items-center justify-between gap-2 text-sm">
            <T>Hide empty groups</T>
            <Switch
              size="sm"
              aria-label={gt`Hide empty groups`}
              disabled={!canEditView}
              checked={group.hideEmpty === true}
              onCheckedChange={(checked) => commit({ ...group, hideEmpty: checked })}
            />
          </label>
          {buckets === null ? null : (
            <div className="space-y-1 border-t pt-2">
              <span className="text-xs text-muted-foreground">
                <T>Groups</T>
              </span>
              {buckets.map((bucket) => (
                <label
                  key={canonicalJson(bucket.key)}
                  className="flex items-center justify-between gap-2 text-sm"
                >
                  <span className="truncate">{bucket.label}</span>
                  <Switch
                    size="sm"
                    aria-label={gt`Show ${{ label: String(bucket.label) }}`}
                    disabled={!canEditView}
                    checked={!isHidden(bucket.key)}
                    onCheckedChange={(shown) =>
                      commit({
                        ...group,
                        hidden: shown
                          ? hidden.filter(
                              (entry) => canonicalJson(entry) !== canonicalJson(bucket.key),
                            )
                          : [...hidden, bucket.key],
                      })
                    }
                  />
                </label>
              ))}
            </div>
          )}
          {known?.type === "board" ? (
            <div className="space-y-1 border-t pt-2">
              <span className="text-xs text-muted-foreground">
                <T>Sub-group by</T>
              </span>
              <PropertyPicker
                label={gt`Sub-group property`}
                placeholder={gt`None`}
                properties={groupable.filter((property) => property.id !== groupProperty)}
                disabledReason={unqueryableReason}
                value={subGroupId ?? null}
                disabled={!canEditView}
                onChange={(property) => {
                  const by = defaultGroupBy(typeOf(property));
                  actions.editView({
                    subGroup: { property, ...(by === undefined ? {} : { by }) },
                  });
                }}
              />
              {subGroupId === undefined ? null : (
                <Button
                  variant="ghost-muted"
                  size="xs"
                  disabled={!canEditView}
                  onClick={() => actions.editView({ subGroup: null })}
                >
                  <T>Remove sub-grouping</T>
                </Button>
              )}
            </div>
          ) : null}
          <Button
            variant="ghost-muted"
            size="xs"
            disabled={!canEditView}
            onClick={() => actions.editView({ group: null })}
          >
            <Trash2Icon />
            <T>Remove grouping</T>
          </Button>
        </>
      )}
    </div>
  );
}
