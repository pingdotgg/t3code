import { useMessages } from "gt-react";
import { useContext, type ReactNode } from "react";

import { SettingsDetailOpenContext } from "./SettingsDetail";
import { SettingsScopeControls } from "./SettingsScopeSentence";
import { settingsPageLabel } from "./settingsPageLabels";
import { settingsPageTitleRef } from "./settingsPageTitle";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

/** The page's title, what it applies to, and the one thing to do on it. */
export function SettingsPageHead({ action }: { readonly action?: ReactNode }) {
  const m = useMessages();
  const pathname = useRenderedSettingsPathname();
  const label = settingsPageLabel(pathname);
  const detailOpen = useContext(SettingsDetailOpenContext);
  if (label === null || detailOpen) return null;
  return (
    <header className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        {/* Takes the focus so Tab and screen readers go on from here, but is no control, so it shows none. */}
        <h1
          key={pathname}
          ref={settingsPageTitleRef}
          tabIndex={-1}
          data-settings-page-title={pathname}
          data-workspace-focus-default=""
          className="outline-none text-balance text-xl @lg/settings-page:text-2xl font-semibold tracking-tight text-foreground"
        >
          {m(label)}
        </h1>
        {action}
      </div>
      <SettingsScopeControls />
    </header>
  );
}
