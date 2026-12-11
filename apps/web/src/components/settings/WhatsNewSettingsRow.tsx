import { T, useGT } from "gt-react";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { WHATS_NEW_URL } from "~/branding";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import {
  loadLatestWhatsNew,
  showWhatsNewByHand,
  useWhatsNewPolicy,
  WHATS_NEW_AFTER_UPDATES_KEY,
} from "~/whatsNew";

import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function WhatsNewSettingsRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [afterUpdates, setAfterUpdates] = useLocalStorage(
    WHATS_NEW_AFTER_UPDATES_KEY,
    true,
    Schema.Boolean,
  );
  const [loading, setLoading] = useState(false);
  const policy = useWhatsNewPolicy();
  if (WHATS_NEW_URL === null || policy.off) return null;
  const url = WHATS_NEW_URL;
  const unavailable = gt`Could not load what's new`;
  const open = async () => {
    setLoading(true);
    const request = await loadLatestWhatsNew(url);
    setLoading(false);
    if (request) {
      showWhatsNewByHand(request);
    } else {
      toastManager.add({ type: "error", title: unavailable });
    }
  };
  return (
    <SettingsRow
      {...setting("whats-new")}
      description={gt`Highlights from the latest release, shown once after each update.`}
      control={
        <div className="flex items-center gap-3">
          <Switch
            checked={afterUpdates}
            onCheckedChange={(checked) => setAfterUpdates(Boolean(checked))}
            aria-label={gt`Show after updates`}
          />
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void open()}>
            <T context="verb, opens a dialog">View</T>
          </Button>
        </div>
      }
    />
  );
}
