import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  isBotProviderDriver,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { Label } from "../components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { primaryServerProvidersAtom } from "../state/server";
import { botsMessages } from "./messages";

export const defaultBotModel = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};

const modelKey = ({ instanceId, model }: ModelSelection) => JSON.stringify([instanceId, model]);

export function BotModelField({
  value,
  onChange,
}: {
  value: ModelSelection;
  onChange: (model: ModelSelection) => void;
}) {
  const m = useMessages();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const models = providers
    .filter((provider) => isBotProviderDriver(provider.driver))
    .flatMap((provider) =>
      provider.models.map((model) => ({
        selection: { instanceId: provider.instanceId, model: model.slug },
        label: `${provider.displayName ?? (provider.driver === "codex" ? "Codex" : "Claude")} · ${model.name}`,
      })),
    );
  if (!models.some(({ selection }) => modelKey(selection) === modelKey(value))) {
    models.unshift({ selection: value, label: `${value.instanceId} · ${value.model}` });
  }
  const choices = models.map(({ selection, label }) => ({ value: modelKey(selection), label }));
  return (
    <div className="grid gap-1.5">
      <Label htmlFor="bot-model">{m(botsMessages.model)}</Label>
      <Select
        items={choices}
        value={modelKey(value)}
        onValueChange={(key) => {
          const choice = models.find(({ selection }) => modelKey(selection) === key);
          if (choice) onChange(choice.selection);
        }}
      >
        <SelectTrigger id="bot-model">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
