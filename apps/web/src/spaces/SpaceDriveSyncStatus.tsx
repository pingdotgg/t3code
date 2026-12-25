import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import { spaceDriveErrorMessage } from "@t2code/client-runtime/state/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceDriveLink,
  SpaceDriveLinkState,
  SpaceDrivePauseReason,
  SpaceId,
  SpacePageId,
} from "@t2code/contracts/spaces";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ExternalLinkIcon,
  GitCompareIcon,
  KeyRoundIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "~/localApi";
import { useEnvironment } from "~/state/environments";
import { spacesEnvironment, useSpacesDriveAccess } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { SpaceDriveSyncConflicts } from "./SpaceDriveSyncConflicts";
import { SpaceDriveSyncReconnect } from "./SpaceDriveSyncReconnect";

const STATES = {
  synced: { label: msg("Synced"), Icon: CheckIcon },
  syncing: { label: msg("Syncing"), Icon: RefreshCwIcon },
  conflict: { label: msg("Conflict"), Icon: GitCompareIcon },
  paused: { label: msg("Paused"), Icon: PauseIcon },
  reconnect: { label: msg("Reconnect"), Icon: TriangleAlertIcon },
} satisfies Record<SpaceDriveLinkState, unknown>;

const PAUSE_REASONS: Record<SpaceDrivePauseReason, string> = {
  user: msg("You paused syncing."),
  doc_trashed: msg("The Google Doc is in the Drive trash."),
  access_lost: msg("Access to the Google Doc was lost."),
  page_trashed: msg("This page was moved to the trash."),
  account_disconnected: msg("The Google account was disconnected."),
  mass_deletion: msg("Syncing would delete more than half of the content."),
  sync_failed: msg("Syncing kept failing."),
};

interface Props {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
  readonly pageId: SpacePageId;
}

/** Header chip for a page linked to a Google Doc. Other pages show nothing. */
export function SpaceDriveSyncStatus(props: Props) {
  const settings = useEnvironment(props.environmentId)?.serverConfig?.settings;
  const enabled = settings?.spacesEnabled === true && settings.googleDriveEnabled === true;
  return enabled ? <EnabledChip {...props} /> : null;
}

function EnabledChip(props: Props) {
  const access = useSpacesDriveAccess(props.environmentId);
  if (!access.supported || !access.canRead) return null;
  return <LinkedChip key={props.pageId} {...props} canOperate={access.canOperate} />;
}

function LinkedChip({ canOperate, ...props }: Props & { readonly canOperate: boolean }) {
  const result = useAtomValue(spacesEnvironment.drive.link(props.environmentId, props.pageId));
  const link = AsyncResult.getOrElse(result, () => null)?.link;
  return link ? <Chip {...props} link={link} canOperate={canOperate} /> : null;
}

function Chip({
  environmentId,
  spaceId,
  pageId,
  link,
  canOperate,
}: Props & { readonly link: SpaceDriveLink; readonly canOperate: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false };
  const syncNow = useAtomCommand(spacesEnvironment.drive.syncNow, options);
  const pause = useAtomCommand(spacesEnvironment.drive.pause, options);
  const resume = useAtomCommand(spacesEnvironment.drive.resume, options);
  const stop = useAtomCommand(spacesEnvironment.drive.stop, options);
  const [dialog, setDialog] = useState<"conflicts" | "reconnect" | null>(null);
  const [busy, setBusy] = useState(false);
  const target = { environmentId, input: { environmentId, pageId } };
  const { label, Icon } = STATES[link.state];
  const paused = link.state === "paused";
  // Resuming cannot bring back a removed account; only signing in again can.
  const needsSignIn = link.state === "reconnect" || link.pauseReason === "account_disconnected";
  const localOnly = link.localOnlyBlockIds.length;

  const run = async <A, E>(command: () => Promise<AtomCommandResult<A, E>>) => {
    setBusy(true);
    const outcome = await command();
    setBusy(false);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome))
      toastManager.add({
        type: "error",
        title: spaceDriveErrorMessage(squashAtomCommandFailure(outcome), m),
      });
  };
  const confirm = async (message: string) =>
    (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
  const resumeSync = async () => {
    const { guard } = link;
    if (!guard) return run(() => resume(target));
    const count = `${guard.deleted} / ${guard.total}`;
    const message =
      guard.side === "spaces"
        ? gt`Resume and delete from this page?\nSynced blocks that will be removed from Spaces: ${{ count }}.`
        : gt`Resume and delete from the Google Doc?\nSynced blocks that will be removed from the Doc: ${{ count }}.`;
    if (await confirm(message))
      await run(() =>
        resume({ environmentId, input: { environmentId, pageId, confirmDeletions: true } }),
      );
  };
  const stopSync = async () => {
    const message = gt`Stop syncing this page?\nThe page and the Google Doc both stay. Later changes are no longer copied between them.`;
    if (await confirm(message)) await run(() => stop(target));
  };

  return (
    <>
      <Menu>
        <MenuTrigger render={<Button variant="ghost" size="xs" />}>
          <Icon aria-hidden />
          <span className="max-sm:sr-only">{m(label)}</span>
          <span className="sr-only">
            <T>Google Drive sync</T>
          </span>
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <div className="max-w-60">
                <p>
                  <T>Google Drive</T>
                </p>
                {paused && link.pauseReason ? <p>{m(PAUSE_REASONS[link.pauseReason])}</p> : null}
                {link.state === "reconnect" ? (
                  <p>
                    <T>Sign in to Google again to continue syncing.</T>
                  </p>
                ) : null}
                {localOnly > 0 ? (
                  <p>
                    {gt`${plural(
                      { localOnly },
                      {
                        one: part`${{ localOnly }} block is not in the Google Doc`,
                        other: part`${{ localOnly }} blocks are not in the Google Doc`,
                      },
                    )}`}
                  </p>
                ) : null}
              </div>
            </MenuGroupLabel>
          </MenuGroup>
          {link.conflictCount > 0 ? (
            <MenuItem onClick={() => setDialog("conflicts")}>
              <GitCompareIcon />
              <T>Resolve conflicts…</T>
            </MenuItem>
          ) : null}
          {needsSignIn ? (
            <MenuItem disabled={!canOperate} onClick={() => setDialog("reconnect")}>
              <KeyRoundIcon />
              <T>Reconnect…</T>
            </MenuItem>
          ) : null}
          {paused && !needsSignIn ? (
            <MenuItem disabled={!canOperate || busy} onClick={() => void resumeSync()}>
              <PlayIcon />
              <T>Resume</T>
            </MenuItem>
          ) : needsSignIn ? null : (
            <>
              <MenuItem
                disabled={!canOperate || busy || link.state === "syncing"}
                onClick={() => void run(() => syncNow(target))}
              >
                <RefreshCwIcon />
                <T>Sync now</T>
              </MenuItem>
              <MenuItem
                disabled={!canOperate || busy}
                onClick={() => void run(() => pause(target))}
              >
                <PauseIcon />
                <T>Pause</T>
              </MenuItem>
            </>
          )}
          <MenuItem onClick={() => void ensureLocalApi().shell.openExternal(link.webViewUrl)}>
            <ExternalLinkIcon />
            <T>Open in Drive</T>
          </MenuItem>
          <MenuSeparator />
          <MenuItem disabled={!canOperate || busy} onClick={() => void stopSync()}>
            <UnlinkIcon />
            <T>Stop syncing</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      {dialog === "conflicts" ? (
        <SpaceDriveSyncConflicts
          environmentId={environmentId}
          pageId={pageId}
          canResolve={canOperate}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "reconnect" ? (
        <SpaceDriveSyncReconnect
          environmentId={environmentId}
          spaceId={spaceId}
          accountId={link.accountId}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
