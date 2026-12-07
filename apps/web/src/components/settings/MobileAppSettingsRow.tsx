import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt(
        "Fork mobile apps are not yet distributed. Open your server's pairing URL in your phone or tablet browser to use the bundled web client.",
      )}
    />
  );
}
