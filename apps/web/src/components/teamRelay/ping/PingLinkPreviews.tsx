import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { messagePreviewLinks, pingLinkHost } from "@t3tools/client-runtime/state/ping-content";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatMessage, TeamRelayConversation } from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { LinkIcon, XIcon } from "lucide-react";

import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import { MenuItem } from "../../ui/menu";
import { toastManager } from "../../ui/toast";
import { useNearViewport } from "../TeamRelayAttachments";

export interface PingLinkPreviewSource {
  readonly environmentId: EnvironmentId;
  readonly conversation: TeamRelayConversation;
  /** Hides a message's previews for everyone; undefined when this client may not change it. */
  readonly onHide: ((message: TeamRelayChatMessage, hidden: boolean) => void) | undefined;
}

/** Previews for a conversation, or undefined where they are off or not allowed. */
export function usePingLinkPreviews(
  environmentId: EnvironmentId,
  conversation: TeamRelayConversation,
): PingLinkPreviewSource | undefined {
  const gt = useGT();
  const config = useServerConfigs().get(environmentId);
  const canHide = useAtomValue(
    teamRelayEnvironment.hidePingLinkPreviews.permissionAtom(environmentId),
  );
  const hide = useAtomCommand(teamRelayEnvironment.hidePingLinkPreviews, {
    label: "Ping link previews",
    reportFailure: false,
  });
  if (
    conversation._tag !== "group" ||
    !isPingFeatureOn(config, "linkPreviews") ||
    config?.settings.messagingLinkPreviews !== true
  )
    return undefined;
  const { groupId } = conversation;
  return {
    environmentId,
    conversation,
    onHide: canHide
      ? (message, hidden) =>
          void hide({ environmentId, input: { groupId, eventId: message.id, hidden } }).then(
            (result) => {
              if (result._tag === "Success") return;
              toastManager.add({
                type: "error",
                title: hidden
                  ? gt`Could not hide the link previews`
                  : gt`Could not show the link previews`,
                description:
                  teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
              });
            },
          )
      : undefined,
  };
}

/** The author's way to hide a message's previews, and the way back once they are hidden. */
export function PingLinkPreviewsMenuItem({
  message,
  source,
}: {
  readonly message: TeamRelayChatMessage;
  readonly source: PingLinkPreviewSource | undefined;
}) {
  const onHide = source?.onHide;
  if (!onHide || messagePreviewLinks(message).length === 0) return null;
  const hidden = message.linkPreviewsHidden === true;
  return (
    <MenuItem onClick={() => onHide(message, !hidden)}>
      <LinkIcon />
      {hidden ? <T>Show link previews</T> : <T>Hide link previews</T>}
    </MenuItem>
  );
}

/** What each page a message links to says about itself, fetched by this computer's server. */
export function PingLinkPreviews({
  message,
  canHide,
  source,
}: {
  readonly message: TeamRelayChatMessage;
  /** It's this person's own message, in a conversation where it can still be edited. */
  readonly canHide: boolean;
  readonly source: PingLinkPreviewSource;
}) {
  const links = message.linkPreviewsHidden ? [] : messagePreviewLinks(message);
  const { ref, near } = useNearViewport(links.length > 0);
  const onHide = canHide ? source.onHide : undefined;
  if (links.length === 0) return null;
  return (
    <div ref={ref} className="grid justify-items-start gap-1">
      {near
        ? links.map((url) => (
            <LinkPreview
              key={url}
              url={url}
              message={message}
              source={source}
              onHide={onHide ? () => onHide(message, true) : undefined}
            />
          ))
        : null}
    </div>
  );
}

function LinkPreview({
  url,
  message,
  source: { environmentId, conversation },
  onHide,
}: {
  readonly url: string;
  readonly message: TeamRelayChatMessage;
  readonly source: PingLinkPreviewSource;
  readonly onHide: (() => void) | undefined;
}) {
  const gt = useGT();
  const target = { environmentId, input: { conversation, eventId: message.id, url } };
  const preview = useEnvironmentQuery(teamRelayEnvironment.pingLinkPreview(target)).data?.preview;
  const picture = useEnvironmentQuery(
    preview?.hasImage ? teamRelayEnvironment.pingLinkPreviewImage(target) : null,
  );
  // A page that can't be read leaves the message as it was: the link itself still works.
  if (!preview) return null;
  const host = pingLinkHost(url);
  const image = picture.data?.image;
  return (
    <div
      role="group"
      aria-label={gt`Preview of ${{ site: host }}`}
      className="group/preview relative mt-1 flex w-md max-w-full gap-3 rounded-lg border bg-messaging-elevated p-3"
    >
      <div className="grid min-w-0 flex-1 content-start gap-0.5">
        <span className="truncate text-messaging-muted text-xs">
          {/* The page picks its own name, so the address it really came from is always there. */}
          {preview.siteName && preview.siteName.toLowerCase() !== host.toLowerCase()
            ? `${preview.siteName} · ${host}`
            : host}
        </span>
        <a
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="line-clamp-2 break-words rounded-sm font-semibold text-info-foreground text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {preview.title ?? host}
        </a>
        {preview.description ? (
          <p className="line-clamp-2 break-words text-messaging-muted text-xs">
            {preview.description}
          </p>
        ) : null}
      </div>
      {preview.hasImage && (image || picture.isPending) ? (
        <div className="size-18 shrink-0 overflow-hidden rounded-md bg-muted">
          {image ? (
            <img
              src={`data:${image.mime};base64,${image.dataBase64}`}
              alt=""
              className="size-full object-cover"
            />
          ) : null}
        </div>
      ) : null}
      {onHide ? (
        <span className="absolute -end-2 -top-2 flex opacity-0 focus-within:opacity-100 group-hover/preview:opacity-100 pointer-coarse:opacity-100">
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={gt`Hide link previews for everyone`}
            onClick={onHide}
          >
            <XIcon />
          </Button>
        </span>
      ) : null}
    </div>
  );
}
