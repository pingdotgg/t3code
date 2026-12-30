import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { sonyPanel, sonyPanelAtom } from "@t3tools/client-runtime/sony-home-theater";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isSonySpeakerAddress } from "@t3tools/contracts/sonyHomeTheater";
import { useGT, useMessages } from "gt-react";
import {
  MinusIcon,
  PlusIcon,
  SpeakerIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
} from "lucide-react";
import { useContext, useState } from "react";
import { useDesktopTools } from "../../desktopTools";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const transportIcons = {
  previous: SkipBackIcon,
  next: SkipForwardIcon,
  play: PlayIcon,
  pause: PauseIcon,
};

export function SonyHomeTheater({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const gt = useGT();
  const setting = useSearchableSetting();
  const registry = useContext(RegistryContext);
  const address = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (s) => s?.sonySpeakerAddress,
  );
  const canControl = useAtomValue(serverEnvironment.controlSony.permissionAtom(environmentId));
  const canConfigure = useAtomValue(serverEnvironment.setupSony.permissionAtom(environmentId));
  const state = useAtomValue(sonyPanelAtom(environmentId));
  const [draft, setDraft] = useState("");
  const { island } = useDesktopTools();
  const shown = useClientSettings((s) => s.notchSonyEnvironmentId === environmentId);
  const [failed, setFailed] = useState(false);
  if (!canControl || address === undefined || (!address && !canConfigure)) return null;
  const panel = sonyPanel(registry, serverEnvironment, environmentId, address, state, m);
  const valid = isSonySpeakerAddress(draft.trim());
  const { mute } = panel;
  const notchTitle = gt`Show Sony controls in the notch`;
  return (
    <SettingsSection {...setting("sony-home-theater")} icon={<SpeakerIcon className="size-4" />}>
      {canConfigure && (
        <>
          <SettingsRow
            title={gt`Devices`}
            description={panel.empty}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={panel.busy}
                onClick={() => void panel.discover()}
              >
                {panel.find}
              </Button>
            }
          />
          {panel.devices.map((device) => (
            <SettingsRow
              key={device.address}
              title={device.name}
              description={device.address}
              control={
                <Button
                  size="sm"
                  disabled={panel.busy || device.address === address}
                  onClick={() => void panel.configure(device.address)}
                >
                  {panel.enable}
                </Button>
              }
            />
          ))}
        </>
      )}
      {address ? (
        <SettingsRow
          title={address}
          description={panel.status}
          control={
            <div className="flex flex-wrap items-center gap-2">
              {panel.playback.map(({ action, label }) => {
                const Icon = transportIcons[action];
                return (
                  <Button
                    key={action}
                    size="sm"
                    variant="outline"
                    aria-label={label}
                    title={label}
                    disabled={panel.busy}
                    onClick={() => void panel.run(action)}
                  >
                    <Icon />
                  </Button>
                );
              })}
              {mute && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={panel.busy}
                  onClick={() => void panel.run(mute.action)}
                >
                  {mute.label}
                </Button>
              )}
              <Button size="sm" disabled={panel.busy} onClick={() => void panel.run("refresh")}>
                {panel.refresh}
              </Button>
              {canConfigure && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={panel.busy}
                  onClick={() => void panel.configure(null)}
                >
                  {panel.disable}
                </Button>
              )}
            </div>
          }
        />
      ) : (
        <SettingsRow
          title={panel.field}
          description={panel.hint}
          control={
            <div className="flex items-center gap-2">
              <div className="w-40">
                <Input
                  size="sm"
                  font="mono"
                  placeholder="192.168.1.50"
                  aria-label={panel.field}
                  value={draft}
                  disabled={panel.busy}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </div>
              <Button
                size="sm"
                disabled={panel.busy || !valid}
                onClick={() => void panel.configure(draft)}
              >
                {panel.enable}
              </Button>
            </div>
          }
        />
      )}
      {panel.levels.map((row) => (
        <SettingsRow
          key={row.channel}
          title={row.label}
          control={
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                aria-label={row.decrease}
                disabled={panel.busy || !row.down}
                onClick={() => void panel.run(row.down)}
              >
                <MinusIcon />
              </Button>
              <span className="min-w-7 text-center text-sm tabular-nums">{row.value}</span>
              <Button
                variant="outline"
                size="sm"
                aria-label={row.increase}
                disabled={panel.busy || !row.up}
                onClick={() => void panel.run(row.up)}
              >
                <PlusIcon />
              </Button>
            </div>
          }
        />
      ))}
      {island?.supported ? (
        <SettingsRow
          title={notchTitle}
          description={
            !island.enabled
              ? gt`Enable Notch Island in General settings to see these controls.`
              : undefined
          }
          control={
            <Switch
              checked={shown}
              aria-label={notchTitle}
              onCheckedChange={(enabled) => {
                setFailed(false);
                void updateClientSettings({
                  notchSonyEnvironmentId: enabled ? environmentId : null,
                }).catch(() => setFailed(true));
              }}
            />
          }
        />
      ) : null}
      {failed || panel.error || (!address && draft && !valid) ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive-foreground">
          {failed ? gt`Could not update desktop settings.` : (panel.error ?? panel.invalid)}
        </p>
      ) : null}
    </SettingsSection>
  );
}
