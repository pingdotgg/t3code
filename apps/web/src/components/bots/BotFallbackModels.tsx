import { BOT_FALLBACK_MODEL_SELECTIONS_MAX } from "@t3tools/contracts/bots";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { NO_PROVIDER_MODEL_SELECTION, type ProviderInstanceEntry } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { ModelEsque } from "../chat/providerIconUtils";
import { getDisplayModelName } from "../chat/providerIconUtils";
import { Button } from "../ui/button";
import { addFallback, moveFallback } from "./botEditor.logic";

/** The ordered models a bot, or every thread, switches to when its model hits a limit. */
export function BotFallbackModels(props: {
  environmentId: EnvironmentId;
  disabled: boolean;
  fallbacks: ReadonlyArray<ModelSelection>;
  primaryInstanceId: ProviderInstanceId | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  isUsable: (instanceId: ProviderInstanceId) => boolean;
  unusableReason: string;
  onChange: (fallbacks: ReadonlyArray<ModelSelection>) => void;
  /** Replaces the bot wording: the list's title and its hint with and without entries. */
  copy?: { readonly title: ReactNode; readonly empty: ReactNode; readonly listed: ReactNode };
}) {
  const gt = useGT();
  const { fallbacks, onChange } = props;
  const label = (selection: ModelSelection) => {
    const entry = props.instanceEntries.find((item) => item.instanceId === selection.instanceId);
    const model = props.modelOptionsByInstance
      .get(selection.instanceId)
      ?.find((option) => option.slug === selection.model);
    const modelName = model ? getDisplayModelName(model) : selection.model;
    return `${entry?.displayName ?? selection.instanceId} · ${modelName}`;
  };
  const excluded = (instanceId: ProviderInstanceId) =>
    instanceId === props.primaryInstanceId
      ? gt`This is the bot's main model.`
      : props.isUsable(instanceId)
        ? null
        : props.unusableReason;
  return (
    <div className="space-y-2 pt-2">
      <p className="text-sm font-medium text-foreground">
        {props.copy?.title ?? <T>Fallback models</T>}
      </p>
      <p className="text-pretty text-sm text-muted-foreground">
        {props.copy !== undefined ? (
          fallbacks.length === 0 ? (
            props.copy.empty
          ) : (
            props.copy.listed
          )
        ) : fallbacks.length === 0 ? (
          <T>
            When the model hits a usage or rate limit, the bot switches to your other signed-in
            providers and continues. Add models to choose the order.
          </T>
        ) : (
          <T>
            When the model hits a limit, the bot tries these in order, then switches back once the
            limit resets.
          </T>
        )}
      </p>
      {fallbacks.length > 0 ? (
        <ol className="space-y-1">
          {fallbacks.map((selection, index) => (
            <li
              key={selection.instanceId}
              className="flex items-center gap-1 rounded-md border border-border/70 py-1 ps-3 pe-1 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">{label(selection)}</span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Move up`}
                disabled={props.disabled || index === 0}
                onClick={() => onChange(moveFallback(fallbacks, index, -1))}
              >
                <ArrowUpIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Move down`}
                disabled={props.disabled || index === fallbacks.length - 1}
                onClick={() => onChange(moveFallback(fallbacks, index, 1))}
              >
                <ArrowDownIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Remove fallback`}
                disabled={props.disabled}
                onClick={() => onChange(fallbacks.filter((_, at) => at !== index))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ol>
      ) : null}
      {fallbacks.length < BOT_FALLBACK_MODEL_SELECTIONS_MAX ? (
        <ProviderModelPicker
          environmentId={props.environmentId}
          disabled={props.disabled}
          activeInstanceId={NO_PROVIDER_MODEL_SELECTION.instanceId}
          model=""
          lockedProvider={null}
          instanceEntries={props.instanceEntries}
          modelOptionsByInstance={props.modelOptionsByInstance}
          isComposerOwned={false}
          triggerLabel={gt`Add fallback model`}
          triggerSuffix={<PlusIcon aria-hidden />}
          getModelDisabledReason={excluded}
          getInstanceDisabledReason={excluded}
          onInstanceModelChange={(instanceId, model) =>
            onChange(addFallback(fallbacks, createModelSelection(instanceId, model)))
          }
        />
      ) : null}
    </div>
  );
}
