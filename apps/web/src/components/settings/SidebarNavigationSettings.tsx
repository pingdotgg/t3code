import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import { T, useGT, useMessages } from "gt-react";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SidebarNavigationSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose which links appear in the sidebar. Settings always stays visible. Saved on this
          device.
        </T>
      }
      resetAction={
        hidden.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Show all navigation entries`}
            onClick={() => setHidden([])}
          />
        ) : null
      }
    >
      <div
        role="group"
        aria-label={gt`Navigation entries`}
        className="flex flex-col gap-1 pt-1 pb-2"
      >
        {OPTIONAL_NAVIGATION_ENTRIES.map((entry) => (
          <label key={entry} className="flex min-h-8 items-center justify-between gap-4 text-body">
            {m(NAVIGATION_ENTRY_LABELS[entry])}
            <Switch
              aria-label={gt`Show ${{ entry: m(NAVIGATION_ENTRY_LABELS[entry]) }} in navigation`}
              checked={!hidden.includes(entry)}
              onCheckedChange={(checked) =>
                setHidden((current) =>
                  checked ? current.filter((value) => value !== entry) : [...current, entry],
                )
              }
            />
          </label>
        ))}
      </div>
    </SettingsRow>
  );
}
