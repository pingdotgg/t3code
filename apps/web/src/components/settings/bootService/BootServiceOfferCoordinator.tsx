import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { type EnvironmentPresentation, useEnvironments } from "~/state/environments";
import { toastManager } from "../../ui/toast";
import { stackedThreadToast } from "../../ui/toastHelpers";
import { bootServiceOfferStartTrigger } from "./bootServiceOffer.logic";
import {
  bootServiceSettingsLink,
  setBootServiceEnabled,
  useBootServiceView,
} from "./bootServiceState";
import { useTurnOnBootService } from "./useTurnOnBootService";

export function BootServiceOfferCoordinator() {
  const { environments } = useEnvironments();
  return environments.map((environment) => (
    <EnvironmentBootServiceOffer key={environment.environmentId} environment={environment} />
  ));
}

function EnvironmentBootServiceOffer({
  environment: { environmentId, label: machine, connection, serverConfig },
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const view = useBootServiceView(environmentId);
  const navigate = useNavigate();
  const canEnable = useAtomValue(setBootServiceEnabled.permissionAtom(environmentId));
  // The switch exists only on the Connections page's map, which needs this breakpoint.
  const roomForRow = useMediaQuery("md");
  const { turnOn, confirmDialog } = useTurnOnBootService(environmentId);
  const [dismissed, setDismissed] = useLocalStorage(
    `t3code:boot-service-offer:dismissed:${environmentId}`,
    false,
    Schema.Boolean,
  );
  const startsAt = bootServiceOfferStartTrigger({
    connected: connection.phase === "connected",
    supported: serverConfig?.environment.capabilities.bootServiceControl === true,
    dismissed,
    canEnable,
    roomForRow,
    view,
  });
  const pending = useRef(false);
  const dismiss = useStableCallback(() => setDismissed(true));
  const enable = useStableCallback(async () => {
    if (pending.current || startsAt === null) return;
    pending.current = true;
    const status = await turnOn(
      () => void navigate(bootServiceSettingsLink(environmentId)),
    ).finally(() => {
      pending.current = false;
    });
    if (
      status?._tag === "on" ||
      status?._tag === "installing" ||
      status?._tag === "needs-lingering"
    ) {
      dismiss();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the toast in sync with the machine's eligibility
  useEffect(() => {
    if (startsAt === null) return;
    const product = "RuCode";
    let active = true;
    const id = toastManager.add({
      ...stackedThreadToast({
        type: "info",
        title:
          startsAt === "login"
            ? m(msg("{machine} doesn't start {product} when you log in", { machine, product }))
            : m(msg("{machine} doesn't start {product} at boot", { machine, product })),
        description: m(msg("Agents there stop if it restarts.")),
        timeout: 0,
        actionProps: { children: m(msg("Turn on…")), onClick: () => void enable() },
        data: {
          secondaryActionProps: {
            children: m(msg("Not now")),
            onClick: () => toastManager.close(id),
          },
        },
      }),
      onClose: () => {
        if (active) dismiss();
      },
    });
    return () => {
      active = false;
      toastManager.close(id);
    };
  }, [startsAt, machine, enable, dismiss]);

  return confirmDialog;
}
