import {
  type AccessSettingsEnvironment,
  irohTunnelAddress,
  irohTunnelEnvironments,
} from "@t3tools/client-runtime/access-settings";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createdPairingLinkEnded,
  delegatableScopes,
  pairingScopePreset,
  resolveDirectPairingUrl,
} from "@t3tools/client-runtime/environment-access";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { rereadAuthAccess } from "@t3tools/client-runtime/state/auth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type AuthAccessSnapshot, AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { CheckIcon, CopyIcon, LinkIcon } from "lucide-react";
import { useRef, useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useCopyToClipboard, namedClipboardTarget } from "../../hooks/useCopyToClipboard";
import { useNowSecond } from "../../hooks/useNowSecond";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentSessionState,
} from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** "Show link" for every machine here whose iroh tunnel is on: the link pairs another machine. */
export function IrohTunnelLinks({
  environments,
}: {
  readonly environments: ReadonlyArray<AccessSettingsEnvironment>;
}) {
  const ready = irohTunnelEnvironments(environments);
  if (ready.length === 0) return null;
  return ready.map((entry) => (
    <IrohTunnelLink key={entry.environment.environmentId} entry={entry} named={ready.length > 1} />
  ));
}

interface MintedLink {
  readonly id: string;
  readonly url: string;
  readonly expiresAt: string;
  readonly staleSnapshot: AuthAccessSnapshot | null;
}

const accessChanges = (environmentId: EnvironmentId) =>
  authEnvironment.accessChanges({ environmentId, input: null });

/** Its own component so the second tick runs only while a link is on screen. */
function MintedLinkDetails({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: MintedLink;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = toServerClock(environmentId, useNowSecond());
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const access = useEnvironmentQuery(canRead ? accessChanges(environmentId) : null).data;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: namedClipboardTarget("link"),
  });
  const snapshot = access?.type === "snapshot" ? access.payload : null;
  if (createdPairingLinkEnded(link, snapshot, nowMs)) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`This pairing link has been used, revoked, or has expired.`}
      </p>
    );
  }
  return (
    <>
      <div className="flex items-center gap-2">
        <Input readOnly value={link.url} />
        <Button
          size="icon-xs"
          variant="outline"
          aria-label={gt`Copy link`}
          onClick={() => copyToClipboard(link.url, undefined)}
        >
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </Button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {formatExpiresInLabel(link.expiresAt, nowMs, m)}
      </p>
    </>
  );
}

function IrohTunnelLink({
  entry,
  named,
}: {
  readonly entry: AccessSettingsEnvironment;
  readonly named: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = entry.environment;
  const session = useEnvironmentSessionState(environmentId);
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<MintedLink | null>(null);
  const [minting, setMinting] = useState(false);
  // Closing or asking again drops the answer of an earlier request.
  const latestMint = useRef(0);

  // A link is minted each time it is shown, so what is pasted has its whole lifetime left.
  const mint = async () => {
    const scopes = pairingScopePreset("standard", delegatableScopes(session.data));
    if (!scopes.every((scope) => readEnvironmentScope(environmentId, scope))) return;
    const current = ++latestMint.current;
    setMinting(true);
    const result = await createPairingCredential({
      environmentId,
      input: { label: m(msg("Iroh tunnel")), scopes },
    });
    if (latestMint.current !== current) return;
    if (result._tag === "Success") {
      setLink({
        id: result.value.id,
        url: resolveDirectPairingUrl(irohTunnelAddress(entry.config)!, result.value.credential),
        expiresAt: DateTime.formatIso(result.value.expiresAt),
        staleSnapshot: readEnvironmentScope(environmentId, AuthAccessReadScope)
          ? rereadAuthAccess(appAtomRegistry, accessChanges(environmentId))
          : null,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the iroh tunnel link`,
          description:
            error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : undefined,
        }),
      );
      setOpen(false);
    }
    setMinting(false);
  };
  const change = (next: boolean) => {
    setOpen(next);
    if (next) return;
    latestMint.current += 1;
    setLink(null);
    setMinting(false);
  };
  const show = () => {
    setLink(null);
    setOpen(true);
    void mint();
  };

  return (
    <>
      <Button size="xs" variant="outline" onClick={show}>
        <LinkIcon className="size-3" />
        {named ? gt`Show link for ${{ label }}` : gt`Show link`}
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{gt`Iroh tunnel`}</DialogTitle>
            <DialogDescription>
              {gt`On the other machine, open T3 Code, choose Add environment, and paste this link.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <p className="mb-2 text-sm font-medium">{label}</p>
            {link === null ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner />
                <T>Creating the link…</T>
              </div>
            ) : (
              <MintedLinkDetails environmentId={environmentId} link={link} />
            )}
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" disabled={minting} onClick={() => void mint()}>
              <T>New link</T>
            </Button>
            <Button size="sm" variant="outline" onClick={() => change(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
