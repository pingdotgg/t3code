import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, ProviderVoiceSettings } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SettingsRow } from "./settingsLayout";

export function CodexVoicePicker({
  environmentId,
  instanceId,
  runtimeVoice,
  onRuntimeVoiceChange,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  runtimeVoice: string;
  onRuntimeVoiceChange: (voice: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(
    serverEnvironment.providerVoiceSettings.permissionAtom(environmentId),
  );
  const request = useAtomCommand(serverEnvironment.providerVoiceSettings, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<ProviderVoiceSettings | null>(null);
  const [pending, setPending] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const selected = settings?.source === "runtime" ? runtimeVoice : settings?.selected;
  const currentName = settings?.voices.find((item) => item.voice === selected)?.name;
  const title = gt`Choose voice`;

  const run = (action: () => Promise<void>) => {
    if (pending || !canManage) return;
    setPending(true);
    setError(null);
    void action()
      .catch((cause: unknown) => {
        setError(thrownErrorMessage(cause, m) ?? gt`An unexpected error occurred.`);
      })
      .finally(() => setPending(false));
  };

  const open = async () => {
    const result = await request({ environmentId, input: { instanceId } });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    setSettings(result.value);
    setChoice(result.value.source === "runtime" ? runtimeVoice : result.value.selected);
  };

  const save = async () => {
    if (!settings || choice === null || choice === selected) return;
    if (settings.source === "runtime") {
      if (!(await onRuntimeVoiceChange(choice))) throw new Error(gt`An unexpected error occurred.`);
    } else {
      const result = await request({
        environmentId,
        input: {
          instanceId,
          change: {
            accountEmail: settings.accountEmail,
            previous: settings.selected,
            voice: choice,
          },
        },
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      setSettings(result.value);
    }
    setChoice(null);
  };

  if (!canManage) return null;
  return (
    <>
      <SettingsRow
        title={gt`Voice`}
        description={
          error && choice === null ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : undefined
        }
        control={
          <Button variant="outline" size="sm" disabled={pending} onClick={() => run(open)}>
            {pending && choice === null
              ? gt`Loading…`
              : error && choice === null
                ? gt`Retry`
                : (currentName ?? title)}
          </Button>
        }
      />
      {settings ? (
        <Dialog
          open={choice !== null}
          onOpenChange={(show) => {
            if (!show && !pending) {
              setChoice(null);
              setError(null);
            }
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>
                {settings.source === "account"
                  ? gt`This changes the voice for your next conversation in ChatGPT and Codex.`
                  : gt`This voice applies to your next call on this provider.`}
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[50dvh] overflow-y-auto px-6 pb-3">
              <RadioGroup
                aria-label={title}
                disabled={pending}
                value={choice ?? selected ?? ""}
                onValueChange={setChoice}
                className="grid grid-cols-2 sm:grid-cols-3"
              >
                {(settings.source === "runtime"
                  ? [{ voice: "", name: gt`Default voice` }, ...settings.voices]
                  : settings.voices
                ).map(({ voice, name }) => (
                  <label
                    key={voice}
                    className="flex cursor-pointer items-center gap-2 rounded-md p-2 text-sm hover:bg-accent"
                  >
                    <Radio value={voice} />
                    <span className="min-w-0 break-words">{name}</span>
                  </label>
                ))}
              </RadioGroup>
            </div>
            {error ? (
              <p role="alert" className="px-6 pb-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setChoice(null);
                  setError(null);
                }}
              >{gt`Cancel`}</Button>
              {error ? (
                <Button disabled={pending} onClick={() => run(open)}>{gt`Reload`}</Button>
              ) : (
                <Button
                  disabled={pending || choice === selected}
                  onClick={() => run(save)}
                >{gt`Save`}</Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
