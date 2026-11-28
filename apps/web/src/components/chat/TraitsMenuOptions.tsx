import { selectableProviderOptionChoices } from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { memo, type ComponentType } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { Badge } from "../ui/badge";
import { MenuGroup, MenuRadioGroup, MenuRadioItem, MenuSeparator as MenuDivider } from "../ui/menu";
import {
  ULTRATHINK_IN_BODY_NOTE,
  useTraitsSelection,
  type TraitsSelectionInput,
} from "./TraitsPicker";

const TRAIT_MENU_LEAD_IDS = new Set(["contextWindow", "fastMode", "serviceTier"]);

const TRAIT_MENU_CONTEXT_LABEL = msg("Context", { $context: "model option name" });
const TRAIT_MENU_SPEED_LABEL = msg("Speed", { $context: "model option name" });

function traitMenuLabel(descriptor: ProviderOptionDescriptor, resolve: MessageResolver): string {
  if (descriptor.id === "contextWindow") return resolve(TRAIT_MENU_CONTEXT_LABEL);
  if (descriptor.id === "fastMode" || descriptor.id === "serviceTier") {
    return resolve(TRAIT_MENU_SPEED_LABEL);
  }
  return descriptor.label;
}

function DefaultBadge() {
  return (
    <Badge variant="outline" size="sm" className="min-w-0">
      <T context="the default option in a list">Default</T>
    </Badge>
  );
}

/**
 * Fork layout of the traits menu: one list with context and speed first, and fast mode as
 * Normal/Fast. `fallback` (upstream's menu) still renders the empty and unavailable-model states.
 */
export const TraitsMenuOptions = memo(function TraitsMenuOptions({
  fallback: Fallback,
  ...props
}: TraitsSelectionInput & { fallback: ComponentType<TraitsSelectionInput> }) {
  const traits = useTraitsSelection(props);
  const resolve = useMessages();
  const { descriptors, primarySelectDescriptor, ultrathinkInBodyText } = traits;

  if (!traits.hasAnyControls || traits.modelIsUnavailable) {
    return <Fallback {...props} />;
  }

  const orderedDescriptors = [
    ...descriptors.filter((descriptor) => TRAIT_MENU_LEAD_IDS.has(descriptor.id)),
    ...descriptors.filter((descriptor) => !TRAIT_MENU_LEAD_IDS.has(descriptor.id)),
  ];

  return (
    <>
      {orderedDescriptors.map((descriptor, index) => {
        if (descriptor.type === "boolean") {
          const selectedValue = descriptor.currentValue === true ? "on" : "off";
          const choices =
            descriptor.id === "fastMode"
              ? ([
                  ["off", "Normal"],
                  ["on", "Fast"],
                ] as const)
              : null;
          return (
            <div key={descriptor.id}>
              {index > 0 ? <MenuDivider /> : null}
              <MenuGroup>
                <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
                  {traitMenuLabel(descriptor, resolve)}
                </div>
                <MenuRadioGroup
                  value={selectedValue}
                  onValueChange={(value) => traits.changeBoolean(descriptor.id, value === "on")}
                >
                  {choices
                    ? choices.map(([value, label]) => (
                        <MenuRadioItem key={value} value={value} hideIndicator closeOnClick>
                          <span className="flex w-full min-w-0 items-center justify-between gap-3">
                            <span>{label}</span>
                          </span>
                        </MenuRadioItem>
                      ))
                    : (["on", "off"] as const).map((value) => (
                        <MenuRadioItem key={value} value={value} hideIndicator closeOnClick>
                          <span className="flex w-full min-w-0 items-center justify-between gap-3">
                            <span>
                              {value === "on" ? (
                                <T context="toggle state">On</T>
                              ) : (
                                <T context="toggle state">Off</T>
                              )}
                            </span>
                          </span>
                        </MenuRadioItem>
                      ))}
                </MenuRadioGroup>
              </MenuGroup>
            </div>
          );
        }

        return (
          <div key={descriptor.id}>
            {index > 0 ? <MenuDivider /> : null}
            <MenuGroup>
              <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
                {traitMenuLabel(descriptor, resolve)}
              </div>
              {ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id ? (
                <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">
                  {resolve(ULTRATHINK_IN_BODY_NOTE)}
                </div>
              ) : null}
              <MenuRadioGroup
                value={traits.selectValue(descriptor)}
                onValueChange={(value) => traits.changeSelect(descriptor, value)}
              >
                {selectableProviderOptionChoices(descriptor).map((option) => (
                  <MenuRadioItem
                    key={option.id}
                    value={option.id}
                    hideIndicator
                    closeOnClick
                    disabled={ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id}
                  >
                    <span className="flex w-full min-w-0 flex-col">
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="min-w-0 truncate">{option.label}</span>
                        {option.isDefault ? <DefaultBadge /> : null}
                      </span>
                      {option.description ? (
                        <span className="max-w-56 text-pretty text-muted-foreground/80 text-xs">
                          {option.description}
                        </span>
                      ) : null}
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
          </div>
        );
      })}
    </>
  );
});
