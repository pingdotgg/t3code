import {
  huddleScreens,
  type HuddleCallState,
  type HuddleNotice,
} from "@t3tools/client-runtime/state/ping-huddle-call";
import type { HuddlePeerState, HuddleTrack } from "@t3tools/client-runtime/state/ping-huddle-mesh";
import type { PingHuddleParticipant } from "@t3tools/contracts/pingHuddle";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { useRouter } from "@tanstack/react-router";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  MaximizeIcon,
  MessageSquareIcon,
  MicIcon,
  MicOffIcon,
  MonitorUpIcon,
  MonitorXIcon,
  PhoneOffIcon,
  PictureInPicture2Icon,
  VideoIcon,
  VideoOffIcon,
} from "lucide-react";

import { syncSidebarModeForSection } from "~/sidebarModeStore";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../ui/alert";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { displayName } from "../teamRelayChat.logic";
import { PingHuddleDevices } from "./PingHuddleDevices";
import { PingHuddleInvite } from "./PingHuddleInvite";
import { huddleCall, showHuddleTrack } from "./pingHuddleClient";
import {
  canOpenHuddleWindow,
  closeHuddleWindow,
  openHuddleWindow,
  revealMainWindow,
} from "./pingHuddleWindow";

const NOTICES = {
  audio: msg("Your microphone can't be used, so you're muted."),
  camera: msg("Your camera can't be used."),
  screen: msg("Your screen can't be shared."),
  "screens-full": msg("Two people are already sharing. One of them has to stop first."),
  "too-large": msg(
    "This device's call setup is too big for the relay, so it can't connect to the others.",
  ),
} satisfies Record<HuddleNotice["kind"], unknown>;

/** The huddle this client is in: who is there, what they show, and this person's own controls. */
export function PingHuddlePanel({
  call,
  overview,
  title,
  isMiniWindow,
}: {
  readonly call: HuddleCallState;
  readonly overview: TeamRelayChatOverview | null;
  readonly title: string;
  readonly isMiniWindow: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const people = overview?.people ?? [];
  const { media, notice, participants, peers, sessionId } = call;
  const rootId = call.huddle?.rootId;
  const failed = peers.filter((peer) => peer.status === "failed");

  const openChat = () => {
    if (isMiniWindow) revealMainWindow();
    syncSidebarModeForSection("messaging");
    void router.navigate({
      to: "/ping/chat",
      search: { c: `g:${call.groupId}`, ...(rootId ? { m: rootId, thread: true } : {}) },
    });
  };
  const share = () => {
    // The app asks which screen in its main window.
    if (isMiniWindow && window.desktopBridge) revealMainWindow();
    void huddleCall.turnOn("screen");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
      <div className="flex items-center gap-1">
        <h2 className="min-w-0 flex-1 truncate font-medium text-sm">{title}</h2>
        <PanelButton label={gt`Open the huddle's chat`} variant="ghost" onClick={openChat}>
          <MessageSquareIcon />
        </PanelButton>
        {isMiniWindow ? (
          <Button size="sm" variant="ghost" onClick={closeHuddleWindow}>
            <T>Back to the app</T>
          </Button>
        ) : canOpenHuddleWindow() ? (
          <PanelButton
            label={gt`Show in a small window`}
            variant="ghost"
            onClick={() => void openHuddleWindow()}
          >
            <PictureInPicture2Icon />
          </PanelButton>
        ) : null}
      </div>

      {notice ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            <span>
              {m(NOTICES[notice.kind])}
              {notice.detail ? ` (${notice.detail})` : ""}
            </span>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="ghost" onClick={huddleCall.dismissNotice}>
              <T>Dismiss</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {failed.length > 0 ? (
        <Alert variant="error" size="compact">
          <AlertTitle>
            {gt`No connection to ${{
              names: failed.map((peer) => displayName(peer.pubkey, people)).join(", "),
            }}`}
          </AlertTitle>
          <AlertDescription>
            <T>
              Huddles connect people directly, and your network or theirs doesn't allow that. You
              can't hear each other. Another network, such as a phone's hotspot, often works.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <HuddleTiles call={call} nameOf={(pubkey) => displayName(pubkey, people)} />
        {call.joinedAt === null ? (
          <p role="status" className="text-messaging-muted text-sm">
            <T>Joining…</T>
          </p>
        ) : (
          <ul aria-label={gt`In this huddle`} className="grid gap-1">
            {participants.map((participant) => (
              <Participant
                key={participant.sessionId}
                participant={participant}
                peer={peers.find((peer) => peer.sessionId === participant.sessionId)}
                isSelf={participant.sessionId === sessionId}
                people={people}
              />
            ))}
          </ul>
        )}
      </div>

      <div role="group" aria-label={gt`Huddle controls`} className="flex items-center gap-1.5">
        {media.audio ? (
          <PanelButton label={gt`Mute`} onClick={() => huddleCall.turnOff("audio")}>
            <MicIcon />
          </PanelButton>
        ) : (
          <PanelButton
            label={gt`Unmute`}
            variant="destructive-outline"
            onClick={() => void huddleCall.turnOn("audio")}
          >
            <MicOffIcon />
          </PanelButton>
        )}
        {media.video ? (
          <PanelButton
            label={gt`Turn camera off`}
            variant="secondary"
            onClick={() => huddleCall.turnOff("camera")}
          >
            <VideoIcon />
          </PanelButton>
        ) : (
          <PanelButton label={gt`Turn camera on`} onClick={() => void huddleCall.turnOn("camera")}>
            <VideoOffIcon />
          </PanelButton>
        )}
        {media.screenSince !== null ? (
          <PanelButton
            label={gt`Stop sharing your screen`}
            variant="secondary"
            onClick={() => huddleCall.turnOff("screen")}
          >
            <MonitorXIcon />
          </PanelButton>
        ) : (
          <PanelButton label={gt`Share your screen`} onClick={share}>
            <MonitorUpIcon />
          </PanelButton>
        )}
        {overview ? <PingHuddleInvite call={call} overview={overview} /> : null}
        <PingHuddleDevices />
        <div className="flex-1" />
        <PanelButton label={gt`Leave`} variant="destructive" onClick={huddleCall.leave}>
          <PhoneOffIcon />
        </PanelButton>
      </div>
    </div>
  );
}

/** An icon with its name in a tooltip. */
function PanelButton({
  label,
  variant = "outline",
  onClick,
  children,
}: {
  readonly label: string;
  readonly variant?: "outline" | "ghost" | "secondary" | "destructive" | "destructive-outline";
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      label={label}
      render={<Button size="icon-sm" variant={variant} aria-label={label} onClick={onClick} />}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

function Participant({
  participant,
  peer,
  isSelf,
  people,
}: {
  readonly participant: PingHuddleParticipant;
  readonly peer: HuddlePeerState | undefined;
  readonly isSelf: boolean;
  readonly people: TeamRelayChatOverview["people"];
}) {
  const gt = useGT();
  const name = displayName(participant.pubkey, people);
  const status = isSelf ? "connected" : (peer?.status ?? "connecting");
  return (
    <li className="flex min-h-8 items-center gap-2 text-sm">
      <TeamRelayAvatar
        pubkey={participant.pubkey}
        people={people}
        size={24}
        surface="elevated"
        className={status === "connected" ? undefined : "opacity-50"}
      />
      <span className="min-w-0 flex-1 truncate">{isSelf ? gt`${{ name }} (you)` : name}</span>
      {status === "connected" ? (
        participant.media.audio ? (
          <MicIcon aria-label={gt`Microphone on`} className="size-4 text-messaging-muted" />
        ) : (
          <MicOffIcon aria-label={gt`Muted`} className="size-4 text-messaging-muted" />
        )
      ) : status === "failed" ? (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Try connecting to ${{ name }} again`}
          onClick={() => huddleCall.retry(participant.sessionId)}
        >
          <T>Try again</T>
        </Button>
      ) : (
        <span role="status" className="text-messaging-muted text-xs">
          {status === "connecting" ? gt`Connecting…` : gt`Reconnecting…`}
        </span>
      )}
    </li>
  );
}

interface Tile {
  readonly id: string;
  readonly track: HuddleTrack;
  readonly label: string;
  readonly isScreen: boolean;
  readonly isMirrored: boolean;
}

/** Shared screens first, then cameras. Only what arrives: someone who isn't connected has none. */
function HuddleTiles({
  call,
  nameOf,
}: {
  readonly call: HuddleCallState;
  readonly nameOf: (pubkey: string) => string;
}) {
  const gt = useGT();
  const tracksOf = (sessionId: string) =>
    sessionId === call.sessionId
      ? call.local
      : call.peers.find((peer) => peer.sessionId === sessionId)?.tracks;
  const screens = huddleScreens(call.participants).flatMap((sessionId): Tile[] => {
    const track = tracksOf(sessionId)?.screen;
    const owner = call.participants.find((one) => one.sessionId === sessionId);
    if (!track || !owner) return [];
    const label =
      sessionId === call.sessionId
        ? gt`Your screen`
        : gt`${{ name: nameOf(owner.pubkey) }}'s screen`;
    return [{ id: `${sessionId}/screen`, track, label, isScreen: true, isMirrored: false }];
  });
  const cameras = call.participants.flatMap(({ sessionId, pubkey, media }): Tile[] => {
    const track = tracksOf(sessionId)?.camera;
    if (!track || !media.video) return [];
    const isMirrored = sessionId === call.sessionId;
    return [
      { id: `${sessionId}/camera`, track, label: nameOf(pubkey), isScreen: false, isMirrored },
    ];
  });
  if (screens.length + cameras.length === 0) return null;
  return (
    <div className="grid shrink-0 grid-cols-2 gap-2">
      {[...screens, ...cameras].map((tile) => (
        <figure
          key={tile.id}
          className={`relative overflow-hidden rounded-md bg-black ${tile.isScreen ? "col-span-2" : ""}`}
        >
          <video
            ref={(element) => showHuddleTrack(element, tile.track)}
            autoPlay
            muted
            playsInline
            aria-label={tile.label}
            className={`aspect-video w-full ${tile.isScreen ? "object-contain" : "object-cover"} ${tile.isMirrored ? "-scale-x-100" : ""}`}
          />
          <figcaption
            aria-hidden
            className="absolute bottom-1 left-1 max-w-[calc(100%-2.5rem)] truncate rounded bg-black/65 px-1.5 py-0.5 text-white text-xs"
          >
            {tile.label}
          </figcaption>
          {tile.isScreen ? (
            <div className="absolute right-1 bottom-1">
              <Button
                size="icon-xs"
                variant="media-close"
                aria-label={gt`Show ${{ screen: tile.label }} full screen`}
                onClick={(event) =>
                  void event.currentTarget
                    .closest("figure")
                    ?.querySelector("video")
                    ?.requestFullscreen()
                    .catch(() => undefined)
                }
              >
                <MaximizeIcon />
              </Button>
            </div>
          ) : null}
        </figure>
      ))}
    </div>
  );
}
