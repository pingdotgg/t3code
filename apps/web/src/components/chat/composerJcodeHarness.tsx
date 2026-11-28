import type {
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import {
  inferJcodeInnerProviderId,
  jcodeProviderForDriverKind,
  jcodeProviderIdForSubProvider,
  readJcodeProviderOption,
  resolveJcodeInnerProvider,
  withJcodeProviderOption,
} from "@t3tools/shared/jcodeInnerProvider";
import type { ComponentProps } from "react";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ChatComposerProps } from "./ChatComposer";
import type { ComposerControlSize } from "./ComposerControl";
import type { ComposerModelPicker } from "./ComposerFooterControls";
import { JcodeHarnessToggle } from "./JcodeHarnessToggle";
import type { ModelEsque } from "./providerIconUtils";
import type { useComposerProviderModel } from "./useComposerProviderModel";

// Optional so TypeScript accepts the spread over the picker's upstream props.
type ComposerPickerOverrides = Partial<
  Pick<
    ComponentProps<typeof ComposerModelPicker>,
    | "onProviderModelSelect"
    | "activeInstanceId"
    | "showJcodeHarness"
    | "lockedProvider"
    | "instanceEntries"
  >
>;

/**
 * The Jcode harness in the composer footer: overrides for the model picker (which hides Jcode
 * and shows the source provider while the harness is on) and the toggle beside it.
 */
export function resolveComposerJcodeHarness(input: {
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerModelOptions: ReturnType<
    typeof useComposerProviderModel
  >["composerModelOptions"];
  readonly selectedInstanceId: ProviderInstanceId;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedModel: string;
  readonly lockedProvider: ChatComposerProps["lockedProvider"];
  readonly providerCatalogPending: boolean;
  readonly activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  readonly multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  readonly onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  readonly isSendBusy: boolean;
  readonly controlSize: ComposerControlSize;
}) {
  const {
    providerInstanceEntries,
    composerModelOptions,
    selectedInstanceId,
    selectedProvider,
    selectedModel,
    lockedProvider,
    providerCatalogPending,
    activeThreadModelSelection,
    multipleModelSelections,
    onProviderModelSelect,
  } = input;
  const jcodeHarnessEntry =
    providerInstanceEntries.find(
      (entry) => entry.driverKind === "jcode" && entry.enabled && entry.isDefault,
    ) ??
    providerInstanceEntries.find((entry) => entry.driverKind === "jcode" && entry.enabled) ??
    providerInstanceEntries.find((entry) => entry.driverKind === "jcode") ??
    null;
  const storedJcodeProvider = readJcodeProviderOption(composerModelOptions?.[selectedInstanceId]);
  const jcodeHarnessSource =
    selectedProvider === "jcode"
      ? (resolveJcodeInnerProvider(storedJcodeProvider) ??
        resolveJcodeInnerProvider(inferJcodeInnerProviderId(selectedModel)))
      : jcodeProviderForDriverKind(selectedProvider);
  const jcodeHarnessOn = selectedProvider === "jcode" && jcodeHarnessSource !== null;
  const jcodeHarnessSourceEntry =
    jcodeHarnessSource === null
      ? null
      : (providerInstanceEntries.find(
          (entry) =>
            entry.driverKind === jcodeHarnessSource.driverKind && entry.enabled && entry.isDefault,
        ) ??
        providerInstanceEntries.find(
          (entry) => entry.driverKind === jcodeHarnessSource.driverKind && entry.enabled,
        ) ??
        null);
  const pickerInstanceEntries =
    selectedProvider === "jcode" && jcodeHarnessSource === null
      ? providerInstanceEntries
      : providerInstanceEntries.filter((entry) => entry.driverKind !== "jcode");
  const pickerActiveInstanceId =
    jcodeHarnessOn && jcodeHarnessSourceEntry && !providerCatalogPending
      ? jcodeHarnessSourceEntry.instanceId
      : providerCatalogPending
        ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
        : selectedInstanceId;
  const pickerLockedProvider =
    lockedProvider === "jcode" && jcodeHarnessSource
      ? jcodeHarnessSource.driverKind
      : lockedProvider;
  const jcodeHarnessDetail = !jcodeHarnessEntry?.enabled
    ? "Enable Jcode to run the selected model through it"
    : jcodeHarnessSource === null
      ? "Jcode cannot route this provider"
      : jcodeHarnessOn
        ? `${jcodeHarnessSource.label} through Jcode`
        : `Run ${jcodeHarnessSource.label} through Jcode`;
  const toggleJcodeHarness = () => {
    if (!jcodeHarnessEntry?.enabled || !jcodeHarnessSource || multipleModelSelections !== null) {
      return;
    }
    if (jcodeHarnessOn) {
      if (!jcodeHarnessSourceEntry) return;
      onProviderModelSelect(jcodeHarnessSourceEntry.instanceId, selectedModel, {
        focusComposer: false,
      });
      return;
    }
    onProviderModelSelect(jcodeHarnessEntry.instanceId, selectedModel, {
      focusComposer: false,
      jcodeProvider: jcodeHarnessSource.id,
    });
  };
  const handleModelPickerSelect: ChatComposerProps["onProviderModelSelect"] = (
    instanceId,
    model,
    options,
  ) => {
    const entry = providerInstanceEntries.find((item) => item.instanceId === instanceId);
    const routedProvider = jcodeProviderForDriverKind(entry?.driverKind);
    if (jcodeHarnessOn && jcodeHarnessEntry?.enabled && routedProvider) {
      onProviderModelSelect(jcodeHarnessEntry.instanceId, model, {
        ...options,
        jcodeProvider: routedProvider.id,
      });
      return;
    }
    onProviderModelSelect(instanceId, model, options);
  };
  const pickerProps: ComposerPickerOverrides = {
    onProviderModelSelect: handleModelPickerSelect,
    activeInstanceId: pickerActiveInstanceId,
    showJcodeHarness: jcodeHarnessOn,
    lockedProvider: pickerLockedProvider,
    instanceEntries: pickerInstanceEntries,
  };
  return {
    pickerProps,
    toggle: jcodeHarnessEntry ? (
      <JcodeHarnessToggle
        pressed={jcodeHarnessOn}
        disabled={
          !jcodeHarnessEntry.enabled ||
          jcodeHarnessSource === null ||
          multipleModelSelections !== null ||
          providerCatalogPending ||
          input.isSendBusy
        }
        size={input.controlSize}
        detail={jcodeHarnessDetail}
        onToggle={toggleJcodeHarness}
      />
    ) : null,
  };
}

/** Keeps the Jcode backend stored in the composer's options on the selection it dispatches. */
export function withStoredJcodeProvider(
  selection: ModelSelection,
  storedOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ModelSelection {
  return withJcodeProviderOption(selection, readJcodeProviderOption(storedOptions));
}

/** A pick of a Jcode model from the list also picks the backend its sub-provider names. */
export function jcodePickOptions(
  instanceId: ProviderInstanceId,
  model: string,
  picker: {
    readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  },
): { jcodeProvider: string } | undefined {
  const entry = picker.instanceEntries.find((candidate) => candidate.instanceId === instanceId);
  if (entry?.driverKind !== "jcode") return undefined;
  const picked = picker.modelOptionsByInstance
    .get(instanceId)
    ?.find((option) => option.slug === model);
  const jcodeProvider = jcodeProviderIdForSubProvider(picked?.subProvider);
  return jcodeProvider ? { jcodeProvider } : undefined;
}
