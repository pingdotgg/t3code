import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { pingMayAlert } from "@t3tools/client-runtime/state/ping-notify";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingHuddleRing } from "@t3tools/contracts/pingHuddle";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import { useEffect } from "react";
import { createPortal } from "react-dom";

import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationTag,
  playNotificationSound,
} from "~/threadNotifications";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../ui/alert";
import { Button } from "../../ui/button";
import { PortalContainerContext } from "../../ui/portal-container";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { usePresenceClock } from "../TeamRelayPresence";
import { useTeamRelayChatEnvironmentId } from "../teamRelayAvailability";
import { channelTitle, displayName } from "../teamRelayChat.logic";
import { PingHuddlePanel } from "./PingHuddlePanel";
import { PingHuddleScreenPicker } from "./PingHuddleScreenPicker";
import { huddleCall, playHuddleTrack, useHuddle, useHuddleDevices } from "./pingHuddleClient";
import { revealMainWindow, useHuddleWindow } from "./pingHuddleWindow";

/** Huddles belong to the app and not to a page, so a call goes on wherever the person goes. */
export function PingHuddleHost() {
  const configs = useServerConfigs();
  const chatEnvironmentId = useTeamRelayChatEnvironmentId();
  const { call, ended } = useHuddle();
  const environmentId = call?.environmentId ?? chatEnvironmentId;
  if (environmentId === null) return null;
  const isOn = isPingFeatureOn(configs.get(environmentId), "huddles");
  if (!isOn && !call && ended === null) return null;
  return <Huddles key={environmentId} environmentId={environmentId} />;
}

function Huddles({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { call, ended } = useHuddle();
  const rings = useAtomValue(teamRelayEnvironment.huddleRings(environmentId));
  const miniWindow = useHuddleWindow((state) => state.open);
  const isNeeded = call !== null || rings.length > 0;
  const { data: overview } = useEnvironmentQuery(
    isNeeded ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const titleOf = (groupId: string) => {
    const channel = overview?.channels.find((one) => one.groupId === groupId);
    return channel && overview ? channelTitle(channel, overview) : gt`Huddle`;
  };
  const panel = call ? (
    <PingHuddlePanel
      call={call}
      overview={overview}
      title={titleOf(call.groupId)}
      isMiniWindow={miniWindow !== null}
    />
  ) : null;
  const isDocked = panel !== null && miniWindow === null;

  return (
    <>
      {call ? <HuddleSound /> : null}
      {isDocked || ended !== null || rings.length > 0 ? (
        <div className="pointer-events-none fixed top-14 right-4 z-40 flex max-h-[calc(100dvh-4.5rem)] w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 *:pointer-events-auto">
          {overview
            ? rings.map((ring) => (
                <Ring
                  key={`${ring.huddle.huddleId}/${ring.at}`}
                  environmentId={environmentId}
                  ring={ring}
                  overview={overview}
                  title={titleOf(ring.groupId)}
                />
              ))
            : null}
          {ended !== null ? (
            <div className="rounded-xl bg-popover shadow-lg">
              <Alert variant="error">
                <AlertDescription>{ended}</AlertDescription>
                <AlertAction>
                  <Button size="xs" variant="ghost" onClick={huddleCall.dismissEnded}>
                    <T>Dismiss</T>
                  </Button>
                </AlertAction>
              </Alert>
            </div>
          ) : null}
          {isDocked ? (
            <section
              aria-label={gt`Huddle`}
              className="flex min-h-0 flex-col rounded-xl border bg-popover text-popover-foreground shadow-lg"
            >
              {panel}
            </section>
          ) : null}
        </div>
      ) : null}
      {miniWindow && panel
        ? createPortal(
            <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
              <title>{gt`Huddle`}</title>
              <OwnerWindowContext value={miniWindow.window}>
                <PortalContainerContext value={miniWindow.popups}>
                  <SharedTooltipProvider>{panel}</SharedTooltipProvider>
                </PortalContainerContext>
              </OwnerWindowContext>
            </div>,
            miniWindow.content,
          )
        : null}
      <PingHuddleScreenPicker />
    </>
  );
}

/** Everyone's voice. Here and not in the panel, which moves between windows. */
function HuddleSound() {
  const { call } = useHuddle();
  const speaker = useHuddleDevices((devices) => devices.speaker);
  return call?.peers.map(({ sessionId, tracks }) =>
    tracks.audio ? (
      <audio
        key={sessionId}
        ref={(element) => playHuddleTrack(element, tracks.audio, speaker)}
        autoPlay
      />
    ) : null,
  );
}

/** Someone asks this person to join. Quiet where the person wants no notifications. */
function Ring({
  environmentId,
  ring,
  overview,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly ring: PingHuddleRing;
  readonly overview: TeamRelayChatOverview;
  readonly title: string;
}) {
  const gt = useGT();
  const act = useAtomCommand(teamRelayEnvironment.huddleAction, { reportFailure: false });
  const global = useClientSettings((settings) => settings.messagingNotifications);
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const doNotDisturb =
    useServerConfigs().get(environmentId)?.settings.messagingDoNotDisturb === true;
  const synced = useAtomValue(teamRelayEnvironment.pingNotifySynced(environmentId));
  const now = usePresenceClock() / 1000;
  const kind = overview.channels.find(({ groupId }) => groupId === ring.groupId)?.kind ?? "private";
  const key = `g:${ring.groupId}`;
  // Being asked to join alerts like a message to this person, also in what holds that back.
  const isQuiet =
    synced === "loading" ||
    !pingMayAlert({
      key,
      kind,
      settings: { global, overrides, doNotDisturb, synced, mutesImported: true },
      now,
    });
  const { huddle, groupId, from } = ring;
  const heading = gt`${{ name: displayName(from, overview.people) }} invites you to a huddle`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rings outside React: a sound and a system notification, closed when the ringing stops
  useEffect(
    () => (isQuiet ? undefined : ringOutside(huddle.huddleId, heading, title)),
    [isQuiet, huddle.huddleId, heading, title],
  );
  if (isQuiet) return null;
  return (
    <div className="rounded-xl bg-popover shadow-lg">
      <Alert variant="info">
        <AlertTitle>{heading}</AlertTitle>
        <AlertDescription>
          <span className="truncate">{title}</span>
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => void huddleCall.join({ environmentId, groupId, huddle })}
            >
              <T>Join</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void act({
                  environmentId,
                  input: { _tag: "decline", groupId, huddleId: huddle.huddleId },
                })
              }
            >
              <T>Decline</T>
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

function ringOutside(huddleId: string, title: string, body: string): () => void {
  const { notificationMode } = getClientSettings();
  if (hasNotificationSound(notificationMode))
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  if (
    document.hasFocus() ||
    !hasDesktopNotifications(notificationMode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return () => undefined;
  try {
    const notification = new Notification(title, {
      body,
      tag: notificationTag(`huddle:${huddleId}`),
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      revealMainWindow();
    });
    return () => notification.close();
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
    return () => undefined;
  }
}
