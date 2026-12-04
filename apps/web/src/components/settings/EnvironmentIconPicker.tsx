import {
  AuthSettingsWriteScope,
  ENVIRONMENT_MACHINE_KINDS,
  EnvironmentColor,
  isEnvironmentMachineKind,
  resolveEnvironmentColor,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";

import * as Schema from "effect/Schema";
import { PaletteIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { ENVIRONMENT_MACHINE_KIND_LABELS, EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";

/** Each hue keeps 3:1 contrast on the default light and dark backgrounds. */
const ENVIRONMENT_COLOR_PRESETS: ReadonlyArray<{
  readonly color: EnvironmentColor;
  readonly label: string | Msg;
}> = [
  { color: "#ef4444", label: msg({ context: "environment color" })`Red` },
  { color: "#ea580c", label: msg({ context: "environment color" })`Orange` },
  { color: "#a16207", label: msg({ context: "environment color" })`Yellow` },
  { color: "#16a34a", label: msg({ context: "environment color" })`Green` },
  { color: "#0d9488", label: msg({ context: "environment color" })`Teal` },
  { color: "#3b82f6", label: msg({ context: "environment color" })`Blue` },
  { color: "#8b5cf6", label: msg({ context: "environment color" })`Purple` },
  { color: "#ec4899", label: msg({ context: "environment color" })`Pink` },
];

const DEFAULT_COLOR_VALUE = "default";
const isEnvironmentColor = Schema.is(EnvironmentColor);

/** Older servers drop an unknown `environmentColor` patch key, so the picker hides there. */
export function supportsEnvironmentColor(
  serverConfig: Pick<ServerConfig, "environment"> | null,
): boolean {
  return serverConfig?.environment.capabilities.environmentColor === true;
}

export function environmentColorPatch(
  value: string,
): { readonly environmentColor: EnvironmentColor | null } | null {
  if (value === DEFAULT_COLOR_VALUE) return { environmentColor: null };
  return isEnvironmentColor(value) ? { environmentColor: value } : null;
}

export function resolveEnvironmentIconPickerLock(
  input: {
    readonly serverConfig: Pick<ServerConfig, "environment"> | null;
    readonly operateAccess: "granted" | "denied" | "pending";
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.serverConfig === null) {
    return resolve(msg("Connect to this environment to change its icon."));
  }
  if (input.operateAccess !== "granted") {
    return resolve(msg("Your session on this environment cannot change its settings."));
  }
  return null;
}

export function EnvironmentIconMenu({
  environmentId,
  serverConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment" | "settings"> | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const operateAccess = useEnvironmentScope(environmentId, AuthSettingsWriteScope)
    ? "granted"
    : "denied";
  const lock = resolveEnvironmentIconPickerLock({ serverConfig, operateAccess }, resolve);
  const detected = serverConfig?.environment.platform.machine ?? "server";
  const resolved = resolveEnvironmentMachineKind(serverConfig);
  const color = resolveEnvironmentColor(serverConfig);
  const supportsColor = supportsEnvironmentColor(serverConfig);
  const lockNotice =
    lock !== null ? (
      <>
        <MenuItem disabled className="whitespace-normal">
          {lock}
        </MenuItem>
        <MenuSeparator />
      </>
    ) : null;

  return (
    <>
      <MenuSub>
        <MenuSubTrigger>
          <EnvironmentMachineIcon kind={resolved} color={color} />
          <T>Icon</T>
        </MenuSubTrigger>
        <MenuSubPopup>
          {lockNotice}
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
                  <EnvironmentMachineIcon kind={kind} color={color} className="size-3.5 shrink-0" />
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
      {supportsColor ? (
        <MenuSub>
          <MenuSubTrigger>
            <PaletteIcon />
            <T>Color</T>
          </MenuSubTrigger>
          <MenuSubPopup>
            {lockNotice}
            <MenuRadioGroup
              value={color?.toLowerCase() ?? DEFAULT_COLOR_VALUE}
              onValueChange={(next) => {
                const patch = environmentColorPatch(next);
                if (lock !== null || patch === null) return;
                updateSettings(patch);
              }}
            >
              <MenuRadioItem value={DEFAULT_COLOR_VALUE} disabled={lock !== null}>
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    kind={resolved}
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {gt({ context: "environment color" })`Default`}
                  </span>
                </span>
              </MenuRadioItem>
              {ENVIRONMENT_COLOR_PRESETS.map((preset) => (
                <MenuRadioItem key={preset.color} value={preset.color} disabled={lock !== null}>
                  <span className="flex min-w-0 items-center gap-2">
                    <EnvironmentMachineIcon
                      kind={resolved}
                      color={preset.color}
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate">{resolve(preset.label)}</span>
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
      ) : null}
    </>
  );
}
