import {
  getDescriptorStringValue,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type {
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ServerProvider,
} from "@t3tools/contracts";
import {
  createModelSelection,
  getProviderOptionCurrentValue,
  pickModelSelection,
} from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { NeuralNebulaEffortSlider } from "../chat/NeuralNebulaEffortSlider";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { TV_FIELD, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { TvTelemetry } from "./TvTelemetry";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

export function tvProviderReady(provider: ServerProvider) {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated"
  );
}

function TvProviderLogo({ provider, className }: { provider: ServerProvider; className: string }) {
  return (
    <span aria-hidden className="flex shrink-0">
      <ProviderInstanceIcon
        driverKind={provider.driver}
        displayName={provider.displayName ?? provider.driver}
        acpRegistryIconUrl={provider.iconUrl}
        iconClassName={className}
      />
    </span>
  );
}

function optionLabel(label: string, gt: ReturnType<typeof useGT>) {
  switch (label) {
    case "Reasoning":
      return gt("Reasoning");
    case "Service Tier":
      return gt("Service Tier");
    case "Cyber Access":
      return gt("Cyber Access");
    default:
      return label;
  }
}

export function TvModelPickerModal({
  current,
  thread,
  shell,
  providers,
  onClose,
  onApply,
}: {
  current: ModelSelection | null;
  thread?: ScopedThreadRef;
  shell: EnvironmentThreadShell | null;
  providers: readonly ServerProvider[];
  onClose: () => void;
  onApply: (selection: ModelSelection) => Promise<boolean>;
}) {
  const gt = useGT();
  const [providerId, setProviderId] = useState<ProviderInstanceId | null>(
    current?.instanceId ??
      providers.find(tvProviderReady)?.instanceId ??
      providers[0]?.instanceId ??
      null,
  );
  const [selection, setSelection] = useState(current);
  const [query, setQuery] = useState("");
  const [applying, setApplying] = useState(false);
  const provider = providers.find((entry) => entry.instanceId === providerId);
  const model = provider?.models.find(
    (entry) => entry.slug === selection?.model && selection.instanceId === providerId,
  );
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const reason = descriptors.find(isReasoningSelect);
  const choices = reason ? selectableProviderOptionChoices(reason) : [];
  const linear = choices.filter((choice) => choice.id !== "default");
  const slider = reason && linear.length >= 2 && linear.length <= 7;
  const term = query.trim().toLowerCase();
  const models =
    provider?.models.filter((entry) =>
      [entry.name, entry.slug, ...(entry.aliases ?? [])].some((label) =>
        label.toLowerCase().includes(term),
      ),
    ) ?? [];

  function setOption(descriptor: ProviderOptionDescriptor, value: string | boolean) {
    if (!selection) return;
    setSelection(
      createModelSelection(selection.instanceId, selection.model, [
        ...(selection.options ?? []).filter((option) => option.id !== descriptor.id),
        { id: descriptor.id, value },
      ]),
    );
  }

  async function apply() {
    if (!selection || !model || !provider || !tvProviderReady(provider) || applying) return;
    setApplying(true);
    const ok = await onApply(selection);
    if (ok) onClose();
    else setApplying(false);
  }

  return (
    <TvModal
      title={gt("Choose an agent model and effort")}
      wide
      open
      onOpenChange={(open) => {
        if (!open && !applying) onClose();
      }}
    >
      <div className="grid min-h-0 divide-y divide-(--silk-soft-edge) overflow-auto wrap-anywhere text-tv-ink md:grid-cols-[minmax(9rem,0.75fr)_minmax(12rem,1.12fr)_minmax(19rem,1.65fr)] md:grid-rows-[minmax(0,1fr)] md:divide-x md:divide-y-0">
        <section className="min-w-0 overflow-auto bg-(image:--silk-picker-sidebar-bg) p-4">
          <h3 className="mb-3 font-semibold text-(--silk-violet)">
            <T>Providers</T>
          </h3>
          <div className="grid gap-2">
            {providers.map((entry) => (
              <TvButton
                key={entry.instanceId}
                className="justify-start text-start text-tv-ink"
                aria-pressed={entry.instanceId === providerId}
                onClick={() => {
                  setProviderId(entry.instanceId);
                  setQuery("");
                  if (entry.instanceId === current?.instanceId) setSelection(current);
                  else if (entry.instanceId !== providerId) {
                    const first =
                      entry.models.find((option) => option.isDefault) ?? entry.models[0];
                    setSelection(first ? createModelSelection(entry.instanceId, first.slug) : null);
                  }
                }}
              >
                <span
                  role="img"
                  aria-label={
                    tvProviderReady(entry) ? gt("Provider ready") : gt("Provider unavailable")
                  }
                  className={cn(
                    "size-2.5 shrink-0 rounded-full",
                    tvProviderReady(entry)
                      ? "bg-(--silk-green) shadow-(--silk-provider-ready-glow)"
                      : "bg-tv-muted/45",
                  )}
                />
                <TvProviderLogo provider={entry} className="size-6" />
                <span className="min-w-0 truncate">{entry.displayName ?? entry.driver}</span>
              </TvButton>
            ))}
          </div>
        </section>
        <section className="flex min-w-0 flex-col gap-3 overflow-auto p-4">
          <h3 className="font-semibold text-(--silk-violet)">
            <T>Models</T>
          </h3>
          <input
            className={TV_FIELD}
            type="search"
            aria-label={gt("Search models")}
            placeholder={gt("Search models")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <div className="flex min-h-0 flex-col gap-1 divide-y divide-(--silk-soft-edge) overflow-auto">
            {models.map((entry) => (
              <TvButton
                key={entry.slug}
                className="h-auto shrink-0 flex-col items-start gap-1 px-3 py-2.5 text-start text-tv-ink"
                aria-pressed={model === entry}
                onClick={() => {
                  if (provider)
                    setSelection(pickModelSelection(selection, provider.instanceId, entry.slug));
                }}
              >
                <span className="max-w-full truncate">{entry.name}</span>
                <span className={cn(TV_MUTED, "font-mono text-sm")}>{entry.slug}</span>
                {entry.capabilities?.optionDescriptors?.some(isReasoningSelect) ? (
                  <span className="rounded-full bg-(--silk-surface-well) px-2 py-0.5 text-xs text-(--silk-cyan)">
                    <T>Adjustable effort</T>
                  </span>
                ) : null}
              </TvButton>
            ))}
            {models.length === 0 ? (
              <p className={TV_MUTED}>
                <T>No matching models</T>
              </p>
            ) : null}
          </div>
        </section>
        <section className="flex min-w-0 flex-col gap-2 overflow-auto px-4 py-2 [&>*]:shrink-0 [&>section]:pt-2">
          {model && provider ? (
            <>
              <div className="rounded-2xl border border-(--silk-selection-edge) bg-(image:--silk-effort-hint-bg) px-4 py-2">
                <div className="flex items-center gap-3">
                  <TvProviderLogo provider={provider} className="size-8" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-(--silk-violet)">
                      <T>Model capabilities</T>
                    </p>
                    <h3 className="text-xl font-semibold text-tv-ink">{model.name}</h3>
                  </div>
                </div>
                {descriptors.length === 0 ? (
                  <p className={TV_MUTED}>
                    <T>No configurable model options</T>
                  </p>
                ) : null}
              </div>
              {slider ? (
                <NeuralNebulaEffortSlider
                  size="tv"
                  label={optionLabel(reason.label, gt)}
                  choices={choices}
                  linear={linear}
                  value={getDescriptorStringValue(reason, selection)}
                  open
                  onPick={(value) => setOption(reason, value)}
                />
              ) : null}
              {descriptors
                .filter((descriptor) => !slider || descriptor !== reason)
                .map((descriptor) => {
                  const value = getProviderOptionCurrentValue(descriptor, selection);
                  return (
                    <fieldset key={descriptor.id} className="min-w-0">
                      <legend className="mb-0.5 font-semibold text-tv-ink">
                        {optionLabel(descriptor.label, gt)}
                      </legend>
                      <div className="flex flex-wrap gap-2">
                        {descriptor.type === "select" ? (
                          selectableProviderOptionChoices(descriptor).map((choice) => (
                            <TvButton
                              key={choice.id}
                              compact
                              aria-pressed={value === choice.id}
                              onClick={() => setOption(descriptor, choice.id)}
                            >
                              {choice.label}
                            </TvButton>
                          ))
                        ) : (
                          <TvButton
                            compact
                            aria-pressed={value === true}
                            onClick={() => setOption(descriptor, value !== true)}
                          >
                            {value === true ? <T>On</T> : <T>Off</T>}
                          </TvButton>
                        )}
                      </div>
                    </fieldset>
                  );
                })}
              {thread ? (
                <TvTelemetry
                  thread={thread}
                  shell={shell}
                  provider={provider}
                  model={model.slug}
                  showContext={
                    shell?.modelSelection.instanceId === providerId &&
                    shell?.modelSelection.model === model.slug
                  }
                  showUsage
                />
              ) : null}
            </>
          ) : (
            <p className={TV_MUTED}>
              <T>Select a model to see its options.</T>
            </p>
          )}
        </section>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-(--silk-soft-edge) px-5 py-3">
        <p className={TV_MUTED}>
          {shell ? (
            <T>The selection applies to your next turn.</T>
          ) : (
            <T>The selection applies to the new thread.</T>
          )}
        </p>
        <TvButton
          silk
          disabled={applying || !model || !provider || !tvProviderReady(provider)}
          onClick={() => void apply()}
        >
          {shell ? <T>Apply to current thread</T> : <T>Use this model</T>}
        </TvButton>
      </footer>
    </TvModal>
  );
}
