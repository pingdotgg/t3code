import { useUiTranslation } from "../../hooks/useUiTranslation";
import { effectiveBotName } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { SETTINGS_SECTION_LABELS } from "./settingsSearch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";

const SETTINGS_LABEL = msg("Settings");

const SETTINGS_BREADCRUMB_LABELS: Readonly<Record<string, string>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/open-source-licenses": msg("Open source licenses"),
};

function settingsBreadcrumbLabel(pathname: string): string | null {
  const normalizedPathname = pathname.replace(/\/+$/, "") || "/";
  return SETTINGS_BREADCRUMB_LABELS[normalizedPathname] ?? null;
}

/** The Bot page is named after the assistant, which the user can rename. */
function useBotBreadcrumbLabel(pathname: string): string | null {
  const scope = useOptionalSettingsScope();
  if ((pathname.replace(/\/+$/, "") || "/") !== "/settings/bot") return null;
  const selectedSettings = scope?.environment?.serverConfig?.settings;
  const settings =
    (selectedSettings?.botEnabled === true ? selectedSettings : null) ??
    scope?.connectedEnvironments.find(
      (environment) => environment.serverConfig?.settings.botEnabled === true,
    )?.serverConfig?.settings ??
    null;
  return settings ? effectiveBotName(settings.botName) : null;
}

export function SettingsBreadcrumb({
  pathname,
  className,
}: {
  pathname: string;
  className?: string;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const sectionLabel = useBotBreadcrumbLabel(pathname) ?? settingsBreadcrumbLabel(pathname);

  return (
    <WorkspaceBreadcrumb
      ariaLabel={t("Settings breadcrumb")}
      {...(className !== undefined ? { className } : {})}
    >
      {sectionLabel ? (
        <>
          <WorkspaceBreadcrumbItem className="max-md:hidden">
            {t(m(SETTINGS_LABEL))}
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator className="max-md:hidden" />
        </>
      ) : null}
      <WorkspaceBreadcrumbItem current className="truncate">
        {t(m(sectionLabel ?? SETTINGS_LABEL))}
      </WorkspaceBreadcrumbItem>
    </WorkspaceBreadcrumb>
  );
}
