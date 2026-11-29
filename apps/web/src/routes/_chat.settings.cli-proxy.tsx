import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";

import { CliProxySettings } from "../components/settings/CliProxySettings";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { serverEnvironment } from "../state/server";

function EnvironmentCliProxySettings({ environmentId }: { environmentId: EnvironmentId }) {
  const settings = useEnvironmentSettings(environmentId);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  return (
    <CliProxySettings
      environmentId={environmentId}
      connection={settings.cliProxy}
      readOnly={!canUpdate}
    />
  );
}

function SettingsCliProxyRoute() {
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment?.connection.phase === "connected" && environment.serverConfig ? (
        <EnvironmentCliProxySettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : (
        <p className="p-4 text-sm text-muted-foreground">
          <T>Connect an environment first.</T>
        </p>
      )}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/cli-proxy")({
  component: SettingsCliProxyRoute,
});
