import { useGT } from "gt-react";
import { MobileAppDownloads } from "../MobileAppDownloads";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt`Get The Hub on your phone or tablet.`}
      control={<MobileAppDownloads />}
    />
  );
}
