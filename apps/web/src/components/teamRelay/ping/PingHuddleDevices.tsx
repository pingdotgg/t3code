import { T, useGT } from "gt-react";
import { Settings2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { canChooseSpeaker, huddleCall, useHuddleDevices } from "./pingHuddleClient";

type Device = Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">;

/** Which microphone and speaker huddles use. The choice is kept for the next one. */
export function PingHuddleDevices() {
  const gt = useGT();
  const { microphone, speaker, noiseSuppression } = useHuddleDevices();
  const [devices, setDevices] = useState<ReadonlyArray<Device>>([]);
  const readDevices = async () => {
    const found = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    // Chromium also lists the system's choice as a device of its own.
    setDevices(found.filter(({ deviceId }) => deviceId !== "" && deviceId !== "default"));
  };
  return (
    <Popover onOpenChange={(open) => void (open && readDevices())}>
      <PopoverTrigger
        render={<Button size="icon-sm" variant="outline" aria-label={gt`Huddle sound settings`} />}
      >
        <Settings2Icon />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-72">
        <div className="grid gap-3 text-sm">
          <DeviceSelect
            label={gt`Microphone`}
            value={microphone}
            devices={devices.filter(({ kind }) => kind === "audioinput")}
            onChange={(value) => {
              useHuddleDevices.setState({ microphone: value });
              void huddleCall.switchMicrophone();
            }}
          />
          {canChooseSpeaker ? (
            <DeviceSelect
              label={gt`Speaker`}
              value={speaker}
              devices={devices.filter(({ kind }) => kind === "audiooutput")}
              onChange={(value) => useHuddleDevices.setState({ speaker: value })}
            />
          ) : null}
          <label className="flex items-center justify-between gap-2">
            <T>Reduce background noise</T>
            <Switch
              size="sm"
              checked={noiseSuppression}
              onCheckedChange={(checked) => {
                useHuddleDevices.setState({ noiseSuppression: checked });
                void huddleCall.switchMicrophone();
              }}
            />
          </label>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function DeviceSelect({
  label,
  value,
  devices,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly devices: ReadonlyArray<Device>;
  readonly onChange: (deviceId: string) => void;
}) {
  const gt = useGT();
  const systemDefault = gt`System default`;
  const selected = devices.find(({ deviceId }) => deviceId === value);
  return (
    <div className="grid gap-1">
      <span>{label}</span>
      <Select value={selected?.deviceId ?? ""} onValueChange={(next) => onChange(next ?? "")}>
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue>{selected?.label ?? systemDefault}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="">{systemDefault}</SelectItem>
          {devices.map(({ deviceId, label: name }) => (
            <SelectItem key={deviceId} value={deviceId}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
