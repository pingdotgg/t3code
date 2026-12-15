import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, ProviderVoiceSettings } from "@t3tools/contracts";
import { useGT } from "gt-react";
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
  const canManage = useAtomValue(
    serverEnvironment.providerVoiceSettings.permissionAtom(environmentId),
  );
  const request = useAtomCommand(serverEnvironment.providerVoiceSettings);
  const [settings, setSettings] = useState<ProviderVoiceSettings | null>(null);
  const [pending, setPending] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const selected = settings?.source === "runtime" ? runtimeVoice : settings?.selected;
  const currentName = settings?.voices.find((item) => item.voice === selected)?.name;
  const title = gt`Choose voice`;

  const open = async () => {
    if (pending || !canManage) return;
    setPending(true);
    const result = await request({ environmentId, input: { instanceId } });
    setPending(false);
    if (result._tag !== "Success") return;
    setSettings(result.value);
    setChoice(result.value.source === "runtime" ? runtimeVoice : result.value.selected);
  };

  const save = async () => {
    if (!settings || choice === null || pending || !canManage || choice === selected) return;
    setPending(true);
    try {
      if (settings.source === "runtime") {
        if (!(await onRuntimeVoiceChange(choice))) return;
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
        if (result._tag !== "Success") return;
        setSettings(result.value);
      }
      setChoice(null);
    } finally {
      setPending(false);
    }
  };

  if (!canManage) return null;
  return (
    <>
      <SettingsRow
        title={gt`Voice`}
        control={
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void open()}>
            {pending && choice === null ? gt`Loading…` : (currentName ?? title)}
          </Button>
        }
      />
      {settings ? (
        <Dialog
          open={choice !== null}
          onOpenChange={(show) => {
            if (!show && !pending) setChoice(null);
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
            <DialogFooter>
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => setChoice(null)}
              >{gt`Cancel`}</Button>
              <Button
                disabled={pending || choice === selected}
                onClick={() => void save()}
              >{gt`Save`}</Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
