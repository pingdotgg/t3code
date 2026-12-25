import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { Artifact, ArtifactShare, ArtifactSummary } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { officePreviewKind } from "@t3tools/shared/filePreview";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, Link2Icon, Share2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useClientSettings } from "~/hooks/useSettings";
import { artifactEnvironment } from "~/state/artifacts";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";

/** The artifact's link while it works. An expired one stays stored, so it can be renewed. */
export function useOpenArtifactShare(artifact: Pick<ArtifactSummary, "share">) {
  const share = artifact.share ?? null;
  const expired = useDeadlinePassed(share === null ? null : Date.parse(share.expiresAt));
  return share === null || expired ? null : share;
}

/** Says whether strangers can open this artifact, and holds the only control that lets them. */
export function ArtifactShareButton(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly saveEdits: () => Promise<boolean>;
}) {
  const gt = useGT();
  const share = useOpenArtifactShare(props.artifact);
  const shareLabel = gt({ context: "verb, give other people a link to this file" })`Share`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          share === null ? (
            <Button size="icon-sm" variant="ghost" aria-label={shareLabel} title={shareLabel} />
          ) : (
            <Button size="sm" variant="secondary" />
          )
        }
      >
        {share === null ? (
          <Share2Icon aria-hidden />
        ) : (
          <>
            <Link2Icon aria-hidden />
            <T context="an artifact that has a working public link">Shared</T>
          </>
        )}
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg">
        <SharePanel {...props} share={share} />
      </PopoverPopup>
    </Popover>
  );
}

function SharePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly saveEdits: () => Promise<boolean>;
  readonly share: ArtifactShare | null;
}) {
  const { artifact, environmentId, share } = props;
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const shareLink = useAtomCommand(artifactEnvironment.shareLink, { reportFailure: false });
  const makeShare = useAtomCommand(artifactEnvironment.share, { reportFailure: false });
  const unshare = useAtomCommand(artifactEnvironment.unshare, { reportFailure: false });
  // Undefined until the server was asked, and null for a link that does not open right now.
  const [url, setUrl] = useState<string | null>();
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "share link",
      unavailableMessage: msg("This browser cannot copy. Select the link and copy it by hand."),
      failureMessage: msg("The link could not be copied. Select it and copy it by hand."),
    },
  });
  const target = { environmentId, input: { artifactId: artifact.id } };

  const settle = <Value,>(result: AtomCommandResult<Value, unknown>) => {
    if (result._tag === "Success") return result.value;
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`Please try again.`,
    );
    return null;
  };
  const run = async <Value,>(command: () => Promise<AtomCommandResult<Value, unknown>>) => {
    setWorking(true);
    setFailure(null);
    const result = await command();
    setWorking(false);
    return settle(result);
  };
  const readLink = useEffectEvent(() => shareLink(target));
  const showLink = useEffectEvent((result: Awaited<ReturnType<typeof shareLink>>) => {
    const link = settle(result);
    if (link !== null) setUrl(link.url);
  });
  const isShared = share !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for the link, which it never sends along with the artifact
  useEffect(() => {
    if (!isShared) return;
    let open = true;
    void readLink().then((result) => {
      if (open) showLink(result);
    });
    return () => {
      open = false;
    };
  }, [isShared]);

  const publish = async () => {
    setWorking(true);
    // What people get is what is on screen, down to the last word typed.
    if (!(await props.saveEdits())) {
      setWorking(false);
      setFailure(gt`Your last changes are not saved yet. Try again once they are.`);
      return;
    }
    const made = await run(() => makeShare(target));
    if (made !== null) setUrl(made.url);
  };
  const end = async () => {
    if ((await run(() => unshare(target))) !== null) setUrl(undefined);
  };
  const newest = artifact.latest.version;
  const isOfficeFile =
    officePreviewKind({ name: artifact.latest.fileName, mimeType: artifact.latest.mimeType }) !==
    null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <PopoverTitle>
          <T>Share a link</T>
        </PopoverTitle>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {share === null ? (
            <T>
              Anyone with the link can view and download version <Var>{newest}</Var> for 7 days.
              They can't see your chats, other versions or anything else.
            </T>
          ) : (
            <T>
              Anyone with the link can view and download version <Var>{share.version}</Var> until{" "}
              <Var>{formatDateTimeTimestamp(share.expiresAt, timestampFormat)}</Var>.
            </T>
          )}
        </p>
        {isOfficeFile ? (
          <p className="text-sm leading-relaxed text-muted-foreground">
            <T>
              The download is the original file, with any comments, speaker notes and hidden sheets.
            </T>
          </p>
        ) : null}
      </div>
      {share !== null && url ? (
        <div className="flex items-center gap-2">
          <Input
            data-broadcast-field
            readOnly
            size="sm"
            aria-label={gt`Share link`}
            value={url}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button size="sm" onClick={() => copyToClipboard(url)}>
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
          </Button>
        </div>
      ) : share !== null && url === null && !working ? (
        <p className="text-sm text-muted-foreground">
          <T>
            This machine isn't reachable on the address this link was made for, so it doesn't open
            right now. Renew it to get one that does.
          </T>
        </p>
      ) : null}
      {failure === null ? null : (
        <p role="alert" className="text-sm text-destructive-foreground">
          {failure}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          <T>Works while this machine is on.</T>
        </span>
        {share === null ? (
          <Button size="sm" disabled={working} onClick={() => void publish()}>
            <T>Create link</T>
          </Button>
        ) : (
          <>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={working}
              onClick={() => void end()}
            >
              <T context="button, ends a public link at once">Turn off</T>
            </Button>
            <Button size="sm" variant="outline" disabled={working} onClick={() => void publish()}>
              {newest > share.version ? (
                <T context="button, makes the public link show a newer version">
                  Share version <Var>{newest}</Var>
                </T>
              ) : (
                <T context="button, makes the public link work for another 7 days">Renew</T>
              )}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
