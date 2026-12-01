import { problemAnalytics } from "@t3tools/client-runtime/problem-analytics";
import { useLocale } from "gt-react";
import { useSyncExternalStore } from "react";

import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const noConsent = () => () => {};

/** The opt-in for Gils Analytics' problem reports (t3code#239), in the shared consent copy. */
export function ProblemReportsSettingsRow() {
  const setting = useSearchableSetting();
  const locale = useLocale();
  const analytics = problemAnalytics();
  const status = useSyncExternalStore(
    analytics === null ? noConsent : (listener) => analytics.consent.subscribe(listener),
    () => analytics?.consent.state.status ?? null,
  );
  if (analytics === null || status === null) return null;
  const copy = analytics.consent.copy(locale);
  return (
    <SettingsRow
      {...setting("problem-reports")}
      description={copy.settingHint}
      control={
        <Switch
          checked={status === "granted"}
          aria-label={copy.settingLabel}
          onCheckedChange={(checked) => {
            if (checked) {
              void analytics.consent.grant();
              return;
            }
            void analytics.consent.revoke();
            toastManager.add({ type: "success", title: copy.revokedToast });
          }}
        />
      }
    />
  );
}
