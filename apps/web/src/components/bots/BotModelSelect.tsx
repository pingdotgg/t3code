import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentProviders } from "~/state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

// Bots run on Claude Code, Antigravity, or Pi; other providers are not bot engines.
const BOT_ENGINE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "antigravity", "pi"]);
const DEFAULT_KEY = "default";

const selectionKey = (selection: ModelSelection | null) =>
  selection === null ? DEFAULT_KEY : `${selection.instanceId}\u0000${selection.model}`;

export function BotModelSelect({
  environmentId,
  value,
  onChange,
  defaultLabel,
  ariaLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly value: ModelSelection | null;
  readonly onChange: (selection: ModelSelection | null) => void;
  /** What the server picks when no model is chosen, such as "Default (Claude Haiku)". */
  readonly defaultLabel: string;
  readonly ariaLabel: string;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const options = providers
    .filter((provider) => provider.enabled && BOT_ENGINE_DRIVERS.has(provider.driver))
    .flatMap((provider) =>
      provider.models
        .filter((model) => model.isLegacy !== true)
        .map((model) => ({
          selection: { instanceId: provider.instanceId, model: model.slug } as ModelSelection,
          label: `${provider.displayName ?? provider.driver} · ${model.name}`,
        })),
    );
  const labels = new Map(options.map((option) => [selectionKey(option.selection), option.label]));
  const currentKey = selectionKey(value);
  const currentLabel =
    currentKey === DEFAULT_KEY
      ? defaultLabel
      : (labels.get(currentKey) ?? (value === null ? defaultLabel : value.model));

  return (
    <Select
      value={currentKey}
      onValueChange={(key) => {
        if (key === DEFAULT_KEY) return onChange(null);
        const match = options.find((option) => selectionKey(option.selection) === key);
        if (match) onChange(match.selection);
      }}
    >
      <SelectTrigger size="sm" aria-label={ariaLabel}>
        <SelectValue>{() => currentLabel}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectItem value={DEFAULT_KEY}>{defaultLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={selectionKey(option.selection)} value={selectionKey(option.selection)}>
            {option.label}
          </SelectItem>
        ))}
        {options.length === 0 ? (
          <SelectItem value="none" disabled>
            {gt("No Claude, Antigravity, or Pi models on this environment")}
          </SelectItem>
        ) : null}
      </SelectPopup>
    </Select>
  );
}
