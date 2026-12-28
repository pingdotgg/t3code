import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { type M, msg } from "gt-i18n";

import { readCodexSetupMode } from "./providerInstanceSettings.ts";

export type CodexCliSwitchStep =
  | { readonly type: "offer"; readonly error: string | null }
  | { readonly type: "working"; readonly label: string; readonly flowId: string | null }
  | {
      readonly type: "browser";
      readonly url: string;
      readonly userCode: string | null;
      readonly flowId: string;
    }
  | { readonly type: "done" };

export function codexCliSwitchStep(
  instanceId: ProviderInstanceId,
  settings: Pick<ServerSettings, "providerInstances"> | null,
  auth: ProviderAuthState | null,
  resolve: M,
): CodexCliSwitchStep | null {
  const instance = settings?.providerInstances[instanceId];
  if (instance === undefined) return null;
  if (readCodexSetupMode(instance.config) !== "managed") return { type: "done" };
  switch (auth?.phase) {
    case "starting":
      return {
        type: "working",
        label: resolve(msg("Setting up Codex CLI…")),
        flowId: auth.flowId,
      };
    case "waiting": {
      const { interaction } = auth;
      if (
        auth.flowId === null ||
        (interaction?.type !== "browser" && interaction?.type !== "deviceCode")
      )
        return {
          type: "working",
          label: resolve(msg("Sign-in is in progress in another client.")),
          flowId: null,
        };
      return {
        type: "browser",
        url: interaction.url,
        userCode: interaction.type === "deviceCode" ? interaction.userCode : null,
        flowId: auth.flowId,
      };
    }
    case "verifying":
      return { type: "working", label: resolve(msg("Switching to Codex CLI…")), flowId: null };
    case "failed":
      return { type: "offer", error: auth.message };
    default:
      return { type: "offer", error: null };
  }
}
