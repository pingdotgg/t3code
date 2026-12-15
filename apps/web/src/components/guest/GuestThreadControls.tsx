import {
  guestSharePermission,
  isRuntimeModeAbove,
  type GuestAction,
  type GuestShareView,
  type OrchestrationV2AppThread,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { ListChecksIcon, SlidersHorizontalIcon } from "lucide-react";

import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName, getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { resolveCompatibleRuntimeMode, runtimeModeConfig } from "../chat/runtimeModeConfig";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

export function GuestThreadControls({
  view,
  thread,
  onAction,
}: {
  readonly view: GuestShareView;
  readonly thread: OrchestrationV2AppThread;
  readonly onAction: (action: GuestAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const selection = thread.modelSelection;
  const isFull = guestSharePermission(view) === "full";
  const providers = isFull ? (view.providers ?? []) : [];
  const visibleProviders = providers
    .map((provider) => ({
      ...provider,
      models: provider.models.filter(
        (model) =>
          !model.isLegacy ||
          (provider.instanceId === selection.instanceId && model.slug === selection.model),
      ),
    }))
    .filter(({ models }) => models.length > 0);
  const currentProvider = providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  const model = currentProvider?.models.find((candidate) => candidate.slug === selection.model);
  const display = model ?? { slug: view.model.name, ...view.model };
  const driver = currentProvider?.driver ?? view.model.driver;
  const label = getTriggerDisplayModelName(display, driver);
  const modelLabel = gt`Model: ${{ model: getDisplayModelName(display) }}`;
  const modelContent = (
    <>
      {driver === null ? null : (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={label}
          className="size-4"
          iconClassName="size-4"
        />
      )}
      <span className="min-w-0 truncate" data-chat-provider-model-picker-label="true">
        {label}
      </span>
    </>
  );
  const options = model?.capabilities
    ? getProviderOptionDescriptors({ caps: model.capabilities, selections: selection.options })
    : [];
  const changeOption = (descriptor: ProviderOptionDescriptor, value: string | boolean) => {
    if (getProviderOptionCurrentValue(descriptor, selection) === value) return;
    const next = (selection.options ?? []).filter((option) => option.id !== descriptor.id);
    if (descriptor.id !== "variant" || value !== DEFAULT_VARIANT_CHOICE_ID) {
      next.push({ id: descriptor.id, value });
    }
    onAction({
      type: "thread.model_selection.set",
      modelSelection: { ...selection, options: next },
    });
  };
  const { mode, modes } = resolveCompatibleRuntimeMode(
    thread.runtimeMode,
    currentProvider?.supportedRuntimeModes,
  );
  const permissions = runtimeModeConfig[mode];
  const plan = thread.interactionMode === "plan";
  return (
    <>
      {visibleProviders.length === 0 ? (
        <ComposerControl
          render={<span />}
          aria-label={modelLabel}
          className="pointer-events-none min-w-0 shrink"
        >
          {modelContent}
        </ComposerControl>
      ) : (
        <Menu>
          <MenuTrigger
            render={<ComposerControl aria-label={modelLabel} className="min-w-0 max-w-44 shrink" />}
          >
            {modelContent}
          </MenuTrigger>
          <MenuPopup side="top" align="start">
            {visibleProviders.map((provider, index) => {
              const current = provider.instanceId === selection.instanceId;
              return (
                <MenuGroup key={provider.instanceId}>
                  {index > 0 ? <MenuSeparator /> : null}
                  <MenuGroupLabel>{provider.displayName ?? provider.driver}</MenuGroupLabel>
                  <MenuRadioGroup
                    value={current ? selection.model : null}
                    onValueChange={(slug: string) => {
                      if (current && slug === selection.model) return;
                      onAction({
                        type: "thread.model_selection.set",
                        modelSelection: { instanceId: provider.instanceId, model: slug },
                      });
                    }}
                  >
                    {provider.models.map((candidate) => (
                      <MenuRadioItem closeOnClick key={candidate.slug} value={candidate.slug}>
                        {getDisplayModelName(candidate)}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
              );
            })}
          </MenuPopup>
        </Menu>
      )}
      {options.length > 0 ? (
        <Menu>
          <MenuTrigger
            render={<ComposerControl aria-label={gt`Model options`} title={gt`Model options`} />}
          >
            <ComposerControlIcon icon={SlidersHorizontalIcon} />
          </MenuTrigger>
          <MenuPopup side="top" align="start">
            {options.map((descriptor) => {
              const value = getProviderOptionCurrentValue(descriptor, selection);
              return descriptor.type === "boolean" ? (
                <MenuCheckboxItem
                  closeOnClick
                  key={descriptor.id}
                  checked={value === true}
                  onCheckedChange={(checked) => changeOption(descriptor, checked)}
                >
                  {descriptor.label}
                </MenuCheckboxItem>
              ) : (
                <MenuGroup key={descriptor.id}>
                  <MenuGroupLabel>{descriptor.label}</MenuGroupLabel>
                  <MenuRadioGroup
                    value={value}
                    onValueChange={(choice: string) => changeOption(descriptor, choice)}
                  >
                    {descriptor.options.map((choice) => (
                      <MenuRadioItem
                        closeOnClick
                        key={choice.id}
                        value={choice.id}
                        title={choice.description}
                      >
                        {choice.label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
      {isFull ? (
        <>
          <Menu>
            <MenuTrigger
              render={
                <ComposerControl
                  aria-label={gt`Permissions: ${{ mode: m(permissions.label) }}`}
                  title={m(permissions.description)}
                />
              }
            >
              <ComposerControlIcon icon={permissions.icon} />
              <span className="hidden sm:inline" data-composer-control-label>
                {m(permissions.label)}
              </span>
            </MenuTrigger>
            <MenuPopup side="top">
              <MenuRadioGroup
                value={mode}
                onValueChange={(next) => {
                  const runtimeMode = modes.find((candidate) => candidate === next);
                  if (runtimeMode && runtimeMode !== mode) {
                    onAction({ type: "thread.runtime_mode.set", runtimeMode });
                  }
                }}
              >
                {modes.map((candidate) => {
                  const config = runtimeModeConfig[candidate];
                  return (
                    <MenuRadioItem
                      closeOnClick
                      aria-label={m(config.label)}
                      key={candidate}
                      value={candidate}
                      disabled={isRuntimeModeAbove(candidate, view.maxRuntimeMode ?? undefined)}
                    >
                      <span className="grid gap-0.5">
                        <span>{m(config.label)}</span>
                        <span className="text-xs text-muted-foreground">
                          {m(config.description)}
                        </span>
                      </span>
                    </MenuRadioItem>
                  );
                })}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          {currentProvider?.showInteractionModeToggle !== false || plan ? (
            <ComposerControl
              aria-label={gt`Plan mode`}
              title={gt`Plan mode`}
              aria-pressed={plan}
              onClick={() =>
                onAction({
                  type: "thread.interaction_mode.set",
                  interactionMode: plan ? "default" : "plan",
                })
              }
            >
              <ComposerControlIcon icon={ListChecksIcon} />
              <span className="hidden sm:inline" data-composer-control-label>{gt`Plan`}</span>
            </ComposerControl>
          ) : null}
        </>
      ) : null}
    </>
  );
}
