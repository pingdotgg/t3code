import { useGT } from "gt-react";

import { useSshLinkPlan } from "../../sshLinkRoutes/sshLinkRoutesState";
import type { SshMachineLinkStatus } from "../../sshLinkRoutes/sshLinkRoutes.logic";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SshLinkRoutesSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const bridge = window.desktopBridge?.sshLinkRoutes;
  const { state, machines } = useSshLinkPlan();
  if (!bridge) return null;

  const describe = (machine: SshMachineLinkStatus): { text: string; failed: boolean } => {
    switch (machine.state) {
      case "linked":
        return { text: gt("Linked both ways"), failed: false };
      case "linking":
        return { text: gt("Linking…"), failed: false };
      case "route-starting":
        return { text: gt("Connecting…"), failed: false };
      case "route-unavailable":
        switch (machine.reason) {
          case "auth":
            return { text: gt("Needs SSH key or agent sign-in"), failed: true };
          case "forward-failed":
            return {
              text: gt("Couldn't open the connection; retries when you reconnect"),
              failed: true,
            };
          case "exited":
            return { text: gt("Connection dropped; retries when you reconnect"), failed: true };
          case "exposed":
            return {
              text: gt("The SSH server shares forwarded ports with its network; link stopped"),
              failed: true,
            };
          case "unverified":
            return {
              text: gt("Couldn't confirm the return port is private; link stopped"),
              failed: true,
            };
          case "no-local-server":
            return { text: gt("This Mac's local server is off"), failed: false };
          default:
            return {
              text: gt("Off", { $context: "status of an SSH machine whose link is switched off" }),
              failed: false,
            };
        }
      case "not-connected":
        return { text: gt("Not connected"), failed: false };
      case "no-route":
        return { text: gt("Can't keep this machine linked over this connection"), failed: false };
      case "linked-environments-off":
        return {
          text: gt("Turn on Linked environments in Labs on both machines"),
          failed: false,
        };
      case "no-permission":
        return { text: gt("This device can't manage links there"), failed: false };
      case "failed":
        return { text: gt("Couldn't link; reconnect to try again"), failed: true };
    }
  };

  return (
    <SettingsRow
      {...searchableSetting("ssh-link-routes")}
      devicePreference
      description={gt(
        "While RuCode is open, this Mac and your connected SSH machines can reach each other, so threads can move between them in either direction.",
      )}
      status={
        state === null ? undefined : machines.length === 0 ? (
          <span className="block">{gt("No SSH machines connected")}</span>
        ) : (
          machines.map((machine) => {
            const { text, failed } = describe(machine);
            return (
              <span key={machine.routeKey} className="flex min-w-0 gap-1">
                <span className="truncate text-foreground">{machine.label}</span>
                <span aria-hidden>·</span>
                <span className={failed ? "text-destructive" : undefined}>{text}</span>
              </span>
            );
          })
        )
      }
      control={
        <Switch
          checked={state?.enabled ?? false}
          disabled={state === null}
          onCheckedChange={(checked) => {
            bridge.setEnabled(Boolean(checked)).catch((cause: unknown) => {
              console.warn("Couldn't change SSH link routes", cause);
            });
          }}
          aria-label={gt("Keep SSH machines linked")}
        />
      }
    />
  );
}
