import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/**
 * T3 Connect can be linked from the host with the CLI when this browser cannot sign in, such as
 * a locally hosted web UI where production Clerk rejects the origin.
 */
export function T3ConnectHostGuidanceRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      title={setting("t3-connect").title}
      description={gt`Run \`t3 connect link\` on the host, then restart T3 Code there.`}
    />
  );
}
