import { FORK_ATTRIBUTION, FORK_LINKS } from "@t3tools/shared/installIdentity";
import { T, useGT } from "gt-react";

import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

/** TRADEMARK.md asks a public fork to say plainly that it is unofficial; Settings → App says it. */
export function ForkAttributionRow() {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`About`}
      description={FORK_ATTRIBUTION}
      control={
        <Button
          render={<a href={FORK_LINKS.repository} target="_blank" rel="noreferrer noopener" />}
          size="sm"
          variant="outline"
        >
          <T>Source code</T>
        </Button>
      }
    />
  );
}
