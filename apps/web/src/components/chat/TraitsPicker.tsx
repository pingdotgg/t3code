import {
  getDescriptorStringValue,
  getTraitSelectChange,
  replaceDescriptorCurrentValue,
  selectableProviderOptionChoices,
  isReasoningSelect,
} from "@t3tools/client-runtime/model-traits";
import {
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  isClaudeUltrathinkPrompt,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { msg, T, useMessages, type Msg } from "gt-react";
import { memo } from "react";
import { GaugeIcon, MoreHorizontalIcon } from "lucide-react";
import {
  Menu,
  MenuGroup,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator as MenuDivider,
  MenuTrigger,
} from "../ui/menu";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { getProviderModelCapabilities, keepsUnavailableModelOptions } from "../../providerModels";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuState } from "./useComposerMenuState";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  describeTraitControl,
  planTraitControlLayout,
  type BooleanTraitDescriptor,
  type SelectTraitDescriptor,
} from "./composerFooterLayout";
import { presentDescriptorLabel, presentOptionLabel } from "./traitsPresentation";

type ProviderOptions = ReadonlyArray<ProviderOptionSelection>;

/**
 * All the picker reads from the prompt while rendering. Passing this instead of
 * the prompt keeps the picker from re-rendering on every keystroke.
 */
export type PromptUltrathink = "none" | "prefix" | "body";

export function readPromptUltrathink(prompt: string): PromptUltrathink {
  if (!isClaudeUltrathinkPrompt(prompt)) return "none";
  return isClaudeUltrathinkPrompt(prompt.replace(/^Ultrathink:\s*/i, "")) ? "body" : "prefix";
}

const SAVED_OPTION_LABELS: Readonly<Record<string, string | Msg>> = {
  agent: msg({ context: "model option name" })`Agent`,
  effort: msg({ context: "model option name" })`Effort`,
  reasoningEffort: msg("Reasoning effort"),
  variant: msg({ context: "model option name" })`Reasoning`,
};

function savedOptionLabel(id: string, resolve: MessageResolver): string {
  const saved = SAVED_OPTION_LABELS[id];
  return saved !== undefined
    ? resolve(saved)
    : id
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/^./, (character) => character.toUpperCase());
}

function buildUnavailableModelOptionDescriptors(
  selections: ProviderOptions | null | undefined,
  resolve: MessageResolver,
): ReadonlyArray<ProviderOptionDescriptor> {
  return (selections ?? []).map((selection) =>
    typeof selection.value === "boolean"
      ? {
          id: selection.id,
          label: savedOptionLabel(selection.id, resolve),
          type: "boolean" as const,
          currentValue: selection.value,
        }
      : {
          id: selection.id,
          label: savedOptionLabel(selection.id, resolve),
          type: "select" as const,
          options: [{ id: selection.value, label: selection.value }],
          currentValue: selection.value,
        },
  );
}

type TraitsPersistence =
  | {
      threadRef?: ScopedThreadRef;
      draftId?: DraftId;
      /** Runs after a change is written to the draft. */
      onDraftModelOptionsChange?: () => void;
      onModelOptionsChange?: never;
    }
  | {
      threadRef?: undefined;
      onDraftModelOptionsChange?: never;
      onModelOptionsChange: (nextOptions: ProviderOptions | undefined) => void;
    };

function DefaultBadge() {
  return (
    <Badge variant="outline" size="sm" className="min-w-0">
      <T context="the default option in a list">Default</T>
    </Badge>
  );
}

function getSelectedTraits(
  provider: ProviderDriverKind,
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  promptUltrathink: PromptUltrathink,
  modelOptions: ProviderOptions | null | undefined,
  allowPromptInjectedEffort: boolean,
  includePlanAgent: boolean | undefined,
  resolve: MessageResolver = m,
) {
  const caps = getProviderModelCapabilities(models, model, provider, includePlanAgent);
  const modelIsUnavailable =
    keepsUnavailableModelOptions(provider, model) &&
    resolveSelectableModel(provider, model, models) === null;
  const descriptors = modelIsUnavailable
    ? buildUnavailableModelOptionDescriptors(
        includePlanAgent
          ? modelOptions
          : modelOptions?.filter((option) => option.id !== "agent" || option.value !== "plan"),
        resolve,
      )
    : getProviderOptionDescriptors({
        caps,
        selections: modelOptions,
      });
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select",
  );
  const booleanDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean",
  );
  const primarySelectDescriptor = selectDescriptors[0] ?? null;
  const contextWindowDescriptor =
    selectDescriptors.find((descriptor) => descriptor.id === "contextWindow") ?? null;
  const agentDescriptor = selectDescriptors.find((descriptor) => descriptor.id === "agent") ?? null;
  const fastModeDescriptor =
    booleanDescriptors.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const thinkingDescriptor =
    booleanDescriptors.find((descriptor) => descriptor.id === "thinking") ?? null;

  const ultrathinkPromptControlled =
    allowPromptInjectedEffort &&
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    promptUltrathink !== "none";
  const ultrathinkInBodyText = ultrathinkPromptControlled && promptUltrathink === "body";
  const effort =
    (ultrathinkPromptControlled
      ? "ultrathink"
      : getDescriptorStringValue(primarySelectDescriptor)) ?? null;
  const thinkingEnabled =
    typeof thinkingDescriptor?.currentValue === "boolean" ? thinkingDescriptor.currentValue : null;
  const contextWindow = getDescriptorStringValue(contextWindowDescriptor);
  const selectedAgent = getDescriptorStringValue(agentDescriptor);
  const selectedAgentLabel = agentDescriptor
    ? getProviderOptionCurrentLabel(agentDescriptor)
    : null;

  return {
    caps,
    descriptors,
    selectDescriptors,
    booleanDescriptors,
    primarySelectDescriptor,
    contextWindowDescriptor,
    agentDescriptor,
    fastModeDescriptor,
    thinkingDescriptor,
    effort,
    thinkingEnabled,
    contextWindow,
    ultrathinkPromptControlled,
    ultrathinkInBodyText,
    selectedAgent,
    selectedAgentLabel,
    modelIsUnavailable,
  };
}

export function getTraitsSectionVisibility(input: {
  provider: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  promptUltrathink?: PromptUltrathink | undefined;
  modelOptions?: ProviderOptions | null | undefined;
  allowPromptInjectedEffort?: boolean;
  includePlanAgent?: boolean | undefined;
  resolve?: MessageResolver;
}) {
  const selected = getSelectedTraits(
    input.provider,
    input.models,
    input.model,
    input.promptUltrathink ?? "none",
    input.modelOptions,
    input.allowPromptInjectedEffort ?? true,
    input.includePlanAgent,
    input.resolve,
  );

  const showEffort = selected.primarySelectDescriptor !== null;
  const showThinking = selected.thinkingDescriptor !== null;
  const showFastMode = selected.fastModeDescriptor !== null;
  const showContextWindow = selected.contextWindowDescriptor !== null;
  const showAgent = selected.agentDescriptor !== null;

  return {
    ...selected,
    showEffort,
    showThinking,
    showFastMode,
    showContextWindow,
    showAgent,
    hasAnyControls:
      showEffort ||
      showThinking ||
      showFastMode ||
      showContextWindow ||
      showAgent ||
      (selected.modelIsUnavailable && selected.descriptors.length > 0),
  };
}

/**
 * `modelOptions` must already carry the composer's implicit defaults (see
 * `withImplicitFastModeDefault`) so the persisted selection matches what the
 * picker would write.
 */
export function getReasoningTraitStep(input: {
  provider: ProviderDriverKind;
  instanceId: ProviderInstanceId;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ProviderOptions | undefined;
  reportedModelSelection: ModelSelection | null | undefined;
  prompt: string;
  includePlanAgent?: boolean | undefined;
  direction: 1 | -1;
}) {
  const selected = getSelectedTraits(
    input.provider,
    input.models,
    input.model,
    readPromptUltrathink(input.prompt),
    input.modelOptions,
    true,
    input.includePlanAgent,
  );
  if (selected.modelIsUnavailable || selected.ultrathinkInBodyText) return null;
  const descriptor = selected.selectDescriptors.find(isReasoningSelect);
  const choices = descriptor ? selectableProviderOptionChoices(descriptor) : [];
  if (!descriptor || choices.length < 2) return null;
  const isPrimary = descriptor.id === selected.primarySelectDescriptor?.id;
  const current =
    isPrimary && selected.ultrathinkPromptControlled
      ? "ultrathink"
      : getDescriptorStringValue(
          descriptor,
          { instanceId: input.instanceId, model: input.model, options: input.modelOptions ?? [] },
          input.reportedModelSelection,
        );
  // Walk the full catalog order so a typed Ultrathink keeps its place, then land on a pickable level.
  const ordered = input.direction > 0 ? descriptor.options : descriptor.options.toReversed();
  const position =
    [current, getDescriptorStringValue(descriptor)]
      .map((value) => ordered.findIndex((option) => option.id === value))
      .find((index) => index >= 0) ?? -1;
  const next = [...ordered.slice(position + 1), ...ordered.slice(0, Math.max(position, 0))].find(
    (option) => choices.includes(option),
  );
  const change = next && getTraitSelectChange(selected, descriptor, input.prompt, next.id);
  return change?.modelOptions ? { prompt: change.prompt, modelOptions: change.modelOptions } : null;
}

export interface TraitsMenuContentProps {
  provider: ProviderDriverKind;
  instanceId?: ProviderInstanceId;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  promptUltrathink?: PromptUltrathink | undefined;
  /** Receives an edit of the live prompt; the picker never holds the prompt text itself. */
  onPromptEdit?: (edit: (prompt: string) => string) => void;
  modelOptions?: ProviderOptions | null | undefined;
  reportedModelSelection?: ModelSelection | null | undefined;
  allowPromptInjectedEffort?: boolean;
  includePlanAgent?: boolean | undefined;
  triggerClassName?: string;
}

export type TraitsSelectionInput = TraitsMenuContentProps & TraitsPersistence;

/** The model's traits with their shown values, and writers that persist a change. */
export function useTraitsSelection({
  provider,
  instanceId,
  models,
  model,
  promptUltrathink,
  onPromptEdit,
  modelOptions,
  reportedModelSelection,
  allowPromptInjectedEffort = true,
  includePlanAgent,
  triggerClassName: _triggerClassName,
  ...persistence
}: TraitsSelectionInput) {
  const modelSelection =
    instanceId && model ? { instanceId, model, options: modelOptions ?? [] } : null;
  const setProviderModelOptions = useComposerDraftStore((store) => store.setProviderModelOptions);
  const resolve = useMessages();
  const updateModelOptions = (nextOptions: ProviderOptions | undefined) => {
    if ("onModelOptionsChange" in persistence) {
      persistence.onModelOptionsChange(nextOptions);
      return;
    }
    const threadTarget = persistence.threadRef ?? persistence.draftId;
    if (!threadTarget) {
      return;
    }
    setProviderModelOptions(threadTarget, provider, nextOptions, {
      ...(instanceId ? { instanceId } : {}),
      model,
      persistSticky: true,
    });
    persistence.onDraftModelOptionsChange?.();
  };
  const selected = getTraitsSectionVisibility({
    provider,
    models,
    model,
    promptUltrathink,
    modelOptions,
    allowPromptInjectedEffort,
    includePlanAgent,
    resolve,
  });
  return {
    ...selected,
    /** The option a select shows, where an Ultrathink prompt owns the primary select. */
    selectValue: (descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>) =>
      selected.ultrathinkPromptControlled && descriptor.id === selected.primarySelectDescriptor?.id
        ? "ultrathink"
        : (getDescriptorStringValue(descriptor, modelSelection, reportedModelSelection) ?? ""),
    currentLabel: (descriptor: ProviderOptionDescriptor) =>
      getProviderOptionCurrentLabel(descriptor, modelSelection, reportedModelSelection),
    changeSelect: (
      descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
      value: string,
    ) => {
      // Whether a pick applies, and the options it writes, do not depend on the prompt text.
      const change = getTraitSelectChange(selected, descriptor, "", value);
      if (!change) return;
      onPromptEdit?.(
        (prompt) => getTraitSelectChange(selected, descriptor, prompt, value)?.prompt ?? prompt,
      );
      updateModelOptions(change.modelOptions);
    },
    changeBoolean: (descriptorId: string, value: boolean) => {
      updateModelOptions(
        buildProviderOptionSelectionsFromDescriptors(
          replaceDescriptorCurrentValue(selected.descriptors, descriptorId, value),
        ),
      );
    },
  };
}

export const ULTRATHINK_IN_BODY_NOTE = msg(
  'Your prompt contains "ultrathink" in the text. Remove it to change this option.',
);

type TraitTraits = ReturnType<typeof useTraitsSelection>;

function isSelectTrait(descriptor: ProviderOptionDescriptor): descriptor is SelectTraitDescriptor {
  return descriptor.type === "select";
}

function isBooleanTrait(
  descriptor: ProviderOptionDescriptor,
): descriptor is BooleanTraitDescriptor {
  return descriptor.type === "boolean";
}

/** One menu body, reused by an individual trait chip and by the overflow menu. */
function TraitMenuGroups({
  traits,
  descriptors,
  resolve,
}: {
  traits: TraitTraits;
  descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  resolve: MessageResolver;
}) {
  if (traits.modelIsUnavailable) {
    return (
      <>
        {descriptors.map((descriptor, index) => {
          const value = traits.currentLabel(descriptor);
          if (!value) return null;
          return (
            <div key={descriptor.id}>
              {index > 0 ? <MenuDivider /> : null}
              <MenuGroup>
                <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
                  {presentDescriptorLabel(descriptor)}
                </div>
                <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">{value}</div>
              </MenuGroup>
            </div>
          );
        })}
      </>
    );
  }

  const selectDescriptors = descriptors.filter(isSelectTrait);
  const booleanDescriptors = descriptors.filter(isBooleanTrait);
  return (
    <>
      {selectDescriptors.map((descriptor, index) => (
        <div key={descriptor.id}>
          {index > 0 ? <MenuDivider /> : null}
          <MenuGroup>
            <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
              {presentDescriptorLabel(descriptor)}
            </div>
            {traits.ultrathinkInBodyText && descriptor.id === traits.primarySelectDescriptor?.id ? (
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
                  disabled={
                    traits.ultrathinkInBodyText &&
                    descriptor.id === traits.primarySelectDescriptor?.id
                  }
                >
                  <span className="flex w-full min-w-0 flex-col">
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="min-w-0 truncate">
                        {presentOptionLabel(option, descriptor)}
                      </span>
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
      ))}
      {booleanDescriptors.map((descriptor, index) => (
        <div key={descriptor.id}>
          {index > 0 || selectDescriptors.length > 0 ? <MenuDivider /> : null}
          <MenuGroup>
            <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
              {presentDescriptorLabel(descriptor)}
            </div>
            <MenuRadioGroup
              value={descriptor.currentValue === true ? "on" : "off"}
              onValueChange={(value) => traits.changeBoolean(descriptor.id, value === "on")}
            >
              {(["on", "off"] as const).map((value) => (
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
      ))}
    </>
  );
}

export const TraitsMenuContent = memo(function TraitsMenuContentImpl(props: TraitsSelectionInput) {
  const traits = useTraitsSelection(props);
  const resolve = useMessages();
  if (!traits.hasAnyControls) return null;
  return <TraitMenuGroups traits={traits} descriptors={traits.descriptors} resolve={resolve} />;
});

const MORE_TRAITS_LABEL = msg("More model options");

const TraitControlMenu = memo(function TraitControlMenuImpl({
  descriptor,
  traits,
  size,
  hidden,
  disabled,
  compressed,
  resolve,
  triggerClassName,
}: {
  descriptor: SelectTraitDescriptor;
  traits: TraitTraits;
  size: ComposerControlSize;
  hidden: boolean;
  disabled: boolean;
  compressed: boolean;
  resolve: MessageResolver;
  triggerClassName?: string | undefined;
}) {
  const [isMenuOpen, setIsMenuOpen] = useComposerMenuState(hidden || disabled);
  const presentation = describeTraitControl(descriptor, traits.currentLabel(descriptor));
  return (
    <Menu open={isMenuOpen} onOpenChange={(open) => setIsMenuOpen(open && !disabled)}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                disabled={disabled}
                aria-label={presentation.ariaLabel}
                size={size}
                className={cn(
                  compressed
                    ? "min-w-0 max-w-28 shrink justify-start overflow-hidden whitespace-nowrap sm:max-w-36"
                    : "shrink-0 whitespace-nowrap",
                  triggerClassName,
                )}
              />
            }
          />
        }
        label={presentation.ariaLabel}
      >
        <ComposerControlIcon icon={GaugeIcon} size={size} />
        <span data-composer-control-label className="min-w-0 truncate">
          {presentation.valueLabel}
        </span>
      </SharedTooltipTrigger>
      <MenuPopup align="start">
        <TraitMenuGroups traits={traits} descriptors={[descriptor]} resolve={resolve} />
      </MenuPopup>
    </Menu>
  );
});

const TraitsOverflowMenu = memo(function TraitsOverflowMenuImpl({
  descriptors,
  traits,
  size,
  hidden,
  disabled,
  resolve,
  triggerClassName,
}: {
  descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  traits: TraitTraits;
  size: ComposerControlSize;
  hidden: boolean;
  disabled: boolean;
  resolve: MessageResolver;
  triggerClassName?: string | undefined;
}) {
  const [isMenuOpen, setIsMenuOpen] = useComposerMenuState(hidden || disabled);
  const label = resolve(MORE_TRAITS_LABEL);
  return (
    <Menu open={isMenuOpen} onOpenChange={(open) => setIsMenuOpen(open && !disabled)}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                disabled={disabled}
                aria-label={label}
                size={size}
                className={cn("shrink-0 whitespace-nowrap", triggerClassName)}
              />
            }
          />
        }
        label={label}
      >
        <ComposerControlIcon icon={MoreHorizontalIcon} size={size} />
      </SharedTooltipTrigger>
      <MenuPopup align="start">
        <TraitMenuGroups traits={traits} descriptors={descriptors} resolve={resolve} />
      </MenuPopup>
    </Menu>
  );
});

/**
 * One control per select descriptor (reasoning, agent/mode, …), with a single overflow
 * menu for the rest and for boolean traits. No label is joined into a compound chip:
 * each chip owns one raw option value and writes only that descriptor's value.
 */
export const TraitsPicker = memo(function TraitsPicker({
  size = "sm",
  hidden = false,
  disabled = false,
  ...props
}: TraitsSelectionInput & {
  size?: ComposerControlSize;
  hidden?: boolean;
  disabled?: boolean;
}) {
  const traits = useTraitsSelection(props);
  const resolve = useMessages();
  if (!traits.hasAnyControls) {
    return null;
  }
  const layout = planTraitControlLayout(traits.selectDescriptors, traits.booleanDescriptors);
  return (
    <>
      {layout.primary.map((descriptor) => (
        <TraitControlMenu
          key={descriptor.id}
          descriptor={descriptor}
          traits={traits}
          size={size}
          hidden={hidden}
          disabled={disabled}
          compressed={props.provider === "codex"}
          resolve={resolve}
          triggerClassName={props.triggerClassName}
        />
      ))}
      {layout.showOverflow ? (
        <TraitsOverflowMenu
          descriptors={[...layout.overflowSelects, ...layout.overflowToggles]}
          traits={traits}
          size={size}
          hidden={hidden}
          disabled={disabled}
          resolve={resolve}
          triggerClassName={props.triggerClassName}
        />
      ) : null}
    </>
  );
});
