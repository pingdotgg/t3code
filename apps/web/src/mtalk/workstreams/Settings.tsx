import { T, useGT } from "gt-react";
import { Switch } from "../../components/ui/switch";
import { persistClientSettingsPatch, useClientSettings } from "../../hooks/useSettings";
export function WorkstreamSettings() {
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const gt = useGT();
  return (
    <div className="flex items-center justify-between gap-4 border-b p-6">
      <div>
        <h3 className="text-sm font-medium">
          <T>Workstreams</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Group related threads and write briefs using Luna, Haiku or Hydrogen on this device.
          </T>
        </p>
      </div>
      <Switch
        aria-label={gt`Workstreams`}
        checked={enabled}
        onCheckedChange={(workstreamsEnabled) => {
          void persistClientSettingsPatch({ workstreamsEnabled });
        }}
      />
    </div>
  );
}
