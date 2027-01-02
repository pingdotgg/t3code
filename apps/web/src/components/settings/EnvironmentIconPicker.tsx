import {
  ENVIRONMENT_MACHINE_KIND_LABELS,
  environmentIconLock,
} from "@t3tools/client-runtime/environment-identity";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ENVIRONMENT_MACHINE_KINDS,
  isEnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";

export function EnvironmentIconMenu({
  environmentId,
  serverConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const lock = environmentIconLock(
    { environment: serverConfig?.environment ?? null, canWriteSettings },
    resolve,
  );
  const detected = serverConfig?.environment.platform.machine ?? "server";
  const resolved = resolveEnvironmentMachineKind(serverConfig);

  return (
    <MenuSub>
      <MenuSubTrigger>
        <EnvironmentMachineIcon kind={resolved} />
        <T>Icon</T>
      </MenuSubTrigger>
      <MenuSubPopup>
        {lock !== null ? (
          <>
            <MenuItem disabled className="whitespace-normal">
              {lock}
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        <MenuRadioGroup
          value={resolved}
          onValueChange={(next) => {
            if (lock !== null || !isEnvironmentMachineKind(next)) return;
            updateSettings({ environmentIcon: next === detected ? null : next });
          }}
        >
          {ENVIRONMENT_MACHINE_KINDS.map((kind) => (
            <MenuRadioItem key={kind} value={kind} disabled={lock !== null}>
              <span className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon kind={kind} className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {resolve(ENVIRONMENT_MACHINE_KIND_LABELS[kind])}
                </span>
                {kind === detected ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {serverConfig?.environment.platform.machine
                      ? gt({ context: "machine kind detected automatically" })`detected`
                      : gt({ context: "machine kind used when none is detected" })`default`}
                  </span>
                ) : null}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}
