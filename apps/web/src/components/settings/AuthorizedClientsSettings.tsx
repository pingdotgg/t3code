import {
  type AccessPairingLink,
  accessScopeCountLabel,
  isHostedAppPairingUrl,
  isTailscaleHttpsEndpoint,
  pairingScopePreset,
  pairingScopeWarning,
  pairingShareOptions,
  resolveAdvertisedEndpointPairingUrl,
  resolveCurrentOriginPairingUrl,
  resolveDirectPairingUrl,
  resolveHostedPairingUrl,
  selectedPairingScopes,
  selectPairingEndpoint,
  selectPairingShareOption,
  togglePairingScopeSelection,
} from "@t3tools/client-runtime/environment-access";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";

import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { AUTH_SCOPE_OPTIONS as PAIRING_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { CheckIcon, PlusIcon, QrCodeIcon } from "lucide-react";
import { type ReactNode, memo, useId, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthGrantScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { useNowSecond } from "../../hooks/useNowSecond";
import { Input } from "../ui/input";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { authEnvironment } from "~/state/auth";
import { readEnvironmentScope } from "~/state/session";
import { useManagedPolicy, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { useAtomCommand } from "~/state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { ChoiceTile, ChoiceTileGroup } from "./ChoiceTile";
import { SettingsInset } from "./SettingsInset";
import { FieldProblem } from "./SettingsItemRow";
import { SettingsNote } from "./SettingsNote";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The server stamps expiry and connection times, so they are read against its clock. */
function useServerNowSecond(environmentId: EnvironmentId | null): number {
  const nowMs = useNowSecond();
  return environmentId === null ? nowMs : toServerClock(environmentId, nowMs);
}

export function AccessScopeSummary({
  scopes,
  label,
}: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const scopeCountLabel = accessScopeCountLabel(scopes, m);

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        closeDelay={100}
        render={
          <button
            type="button"
            aria-label={gt`${{ label }}: show ${{ scopes: scopeCountLabel }}`}
            className="cursor-help underline decoration-border underline-offset-2 focus-visible:outline-hidden hover:text-foreground focus-visible:text-foreground"
          />
        }
      >
        {scopeCountLabel}
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        tooltipStyle
        className="w-max max-w-80 whitespace-normal"
      >
        <p className="mb-1 font-medium">
          <T>Granted scopes</T>
        </p>
        <div className="flex flex-col gap-0.5">
          {scopes.map((scope) => (
            <code key={scope} className="font-mono text-foreground/85">
              {scope}
            </code>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

type PairingLinkListRowProps = {
  environmentId: EnvironmentId | null;
  pairingLink: AccessPairingLink;
  /** The environment isn't answering, so the link may have ended since it was listed. */
  mayBeUsed?: boolean;
  credential: string | undefined;
  defaultShareOpen: boolean;
  /** Whether this page is served by the environment the link pairs with. */
  servedByEnvironment: boolean;
  endpointUrl: string | null | undefined;
  endpoints: ReadonlyArray<AdvertisedEndpoint>;
  defaultEndpointKey: string | null;
  revokingPairingLinkId: string | null;
  onRevoke: (id: string) => void;
  canRevoke: boolean;
};

export const PairingLinkListRow = memo(function PairingLinkListRow({
  environmentId,
  pairingLink,
  mayBeUsed = false,
  credential,
  defaultShareOpen,
  servedByEnvironment,
  endpointUrl,
  endpoints,
  defaultEndpointKey,
  revokingPairingLinkId,
  onRevoke,
  canRevoke,
}: PairingLinkListRowProps) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useServerNowSecond(environmentId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expiresAtMs = new Date(pairingLink.expiresAt).getTime();
  const [isRevealDialogOpen, setIsRevealDialogOpen] = useState(false);
  const [isQrPanelOpen, setIsQrPanelOpen] = useState(defaultShareOpen);
  // The new link's row can mount before it is marked as the one just created.
  const [prevDefaultShareOpen, setPrevDefaultShareOpen] = useState(defaultShareOpen);
  if (defaultShareOpen !== prevDefaultShareOpen) {
    setPrevDefaultShareOpen(defaultShareOpen);
    if (defaultShareOpen) setIsQrPanelOpen(true);
  }
  const [qrEndpointId, setQrEndpointId] = useState<string | null>(null);
  const qrPanelId = useId();

  const hostedAppUrl = configuredHostedAppUrl();
  const currentOriginPairingUrl = credential
    ? resolveCurrentOriginPairingUrl(credential, window.location.href)
    : null;
  const hostedPairingUrl =
    credential && endpointUrl != null && endpointUrl !== ""
      ? resolveHostedPairingUrl(endpointUrl, credential, hostedAppUrl)
      : null;
  const endpointPairingUrl = (() => {
    const endpoint = selectPairingEndpoint(endpoints, defaultEndpointKey);
    return endpoint && credential
      ? resolveAdvertisedEndpointPairingUrl(endpoint, credential, hostedAppUrl)
      : null;
  })();
  const endpointCopyOptions = credential
    ? pairingShareOptions({ endpoints, credential, hostedAppUrl }, m)
    : [];
  const shareablePairingUrl =
    endpointPairingUrl ??
    (credential && endpointUrl != null && endpointUrl !== ""
      ? (hostedPairingUrl ?? resolveDirectPairingUrl(endpointUrl, credential))
      : servedByEnvironment
        ? currentOriginPairingUrl
        : null);
  const [failedCopyValue, setFailedCopyValue] = useState<string | null>(null);
  const revealValue = failedCopyValue ?? shareablePairingUrl ?? credential ?? "";
  const isRevealValueUrl = revealValue !== credential;
  const isRevealValueHostedAppPairingUrl = isRevealValueUrl && isHostedAppPairingUrl(revealValue);
  const isRevealValueQrShareable =
    endpointCopyOptions.find((option) => option.url === revealValue)?.qrShareable ?? true;
  const canCopyToClipboard =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    navigator.clipboard?.writeText != null;

  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<{
    value: string;
    kind: "code" | "hosted-link" | "link";
  }>({
    onCopy: ({ value }) => setCopiedValue(value),
    onError: (error, { value, kind }) => {
      // Captured per attempt so concurrent copies cannot make the dialog
      // reveal a different value than the one that failed.
      setFailedCopyValue(value);
      setIsRevealDialogOpen(true);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: canCopyToClipboard
            ? kind === "hosted-link"
              ? gt`Could not copy hosted app link`
              : kind === "link"
                ? gt`Could not copy pairing URL`
                : gt`Could not copy pairing code`
            : gt`Clipboard copy unavailable`,
          description: canCopyToClipboard
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Showing the full value instead.`,
        }),
      );
    },
  });

  const copyPairingValue = (value: string, kind: "code" | "hosted-link" | "link") => {
    copyToClipboard(value, { value, kind });
  };

  const copyKindForUrl = (url: string): "hosted-link" | "link" =>
    isHostedAppPairingUrl(url) ? "hosted-link" : "link";

  const handleCopyCode = () => {
    if (credential) copyPairingValue(credential, "code");
  };
  const isCodeCopied = isCopied && copiedValue === credential;

  const expiresAbsolute = formatAccessTimestamp(pairingLink.expiresAt, timestampFormat);

  const primaryLabel = pairingLink.label ?? gt`Pairing link`;
  const selectedQrOption = selectPairingShareOption(
    endpointCopyOptions,
    qrEndpointId,
    defaultEndpointKey,
  );
  const qrPairingUrl = selectedQrOption?.url ?? shareablePairingUrl;
  const isLinkCopied = isCopied && copiedValue === qrPairingUrl;
  const canRenderQrForSelection = selectedQrOption?.qrShareable ?? true;
  if (expiresAtMs <= nowMs) {
    return null;
  }

  return (
    <div className="py-2.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 data-broadcast-private className="text-sm font-medium text-foreground">
              {primaryLabel}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            <SharedTooltipTrigger
              render={<span />}
              label={
                <span className="block whitespace-pre-line">
                  {gt`Created ${{ created: formatAccessTimestamp(pairingLink.createdAt, timestampFormat) }}
Expires ${{ expires: expiresAbsolute }}`}
                </span>
              }
            >
              {formatExpiresInLabel(pairingLink.expiresAt, nowMs, m)}
            </SharedTooltipTrigger>
            {", "}
            <AccessScopeSummary scopes={pairingLink.scopes} label={gt`Pairing link scopes`} />
          </p>
          {mayBeUsed ? (
            <p className="text-xs text-muted-foreground">
              {gt`It may have been used already. This connection can't tell.`}
            </p>
          ) : null}
          {!credential ? (
            <p className="text-xs text-muted-foreground">
              <T>Create a new link to share from this client.</T>
            </p>
          ) : shareablePairingUrl === null ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Copy the token and pair from another client using this backend&apos;s reachable
                host.
              </T>
            </p>
          ) : null}
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {shareablePairingUrl && canCopyToClipboard ? (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={isQrPanelOpen}
              aria-controls={qrPanelId}
              onClick={() => setIsQrPanelOpen((open) => !open)}
            >
              <QrCodeIcon aria-hidden />
              <T>Share</T>
            </Button>
          ) : null}
          <Dialog
            open={credential !== undefined && isRevealDialogOpen}
            onOpenChange={(open) => {
              setIsRevealDialogOpen(open);
              if (!open) setFailedCopyValue(null);
            }}
          >
            {!credential ? null : canCopyToClipboard ? (
              shareablePairingUrl ? null : (
                <Button size="sm" variant="outline" onClick={handleCopyCode}>
                  {isCodeCopied ? <CheckIcon aria-hidden /> : null}
                  {isCodeCopied ? gt`Copied` : gt`Copy code`}
                </Button>
              )
            ) : (
              <DialogTrigger render={<Button size="sm" variant="outline" />}>
                {shareablePairingUrl ? gt`Show link` : gt`Show code`}
              </DialogTrigger>
            )}
            <DialogPopup className="max-w-md">
              <DialogHeader>
                <DialogTitle>
                  {isRevealValueUrl
                    ? isRevealValueHostedAppPairingUrl
                      ? gt`Hosted app pairing link`
                      : gt`Pairing link`
                    : gt`Pairing code`}
                </DialogTitle>
                <DialogDescription>
                  {isRevealValueUrl
                    ? isRevealValueHostedAppPairingUrl
                      ? gt`Clipboard copy is unavailable here. Open or manually copy this hosted app link on the device you want to connect.`
                      : gt`Clipboard copy is unavailable here. Open or manually copy this full pairing URL on the device you want to connect.`
                    : gt`Clipboard copy is unavailable here. Manually copy this code into another client.`}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <Textarea
                  data-broadcast-field
                  readOnly
                  value={revealValue}
                  rows={isRevealValueUrl ? 4 : 3}
                  onFocus={(event) => event.currentTarget.select()}
                  onClick={(event) => event.currentTarget.select()}
                />
                {isRevealValueUrl && isRevealValueQrShareable ? (
                  <div className="flex justify-center rounded-xl border border-border/60 bg-muted/30 p-4">
                    <QRCodeSvg
                      value={revealValue}
                      size={132}
                      level="M"
                      marginSize={2}
                      title={gt`Pairing link. Scan to open on another device`}
                    />
                  </div>
                ) : null}
              </DialogPanel>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setIsRevealDialogOpen(false)}>
                  <T>Done</T>
                </Button>
                {canCopyToClipboard ? (
                  <Button variant="outline" onClick={handleCopyCode}>
                    {isCodeCopied ? <CheckIcon aria-hidden /> : null}
                    {isCodeCopied ? gt`Copied` : gt`Copy code`}
                  </Button>
                ) : null}
              </DialogFooter>
            </DialogPopup>
          </Dialog>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!canRevoke || revokingPairingLinkId === pairingLink.id}
            onClick={() => void onRevoke(pairingLink.id)}
          >
            {revokingPairingLinkId === pairingLink.id ? gt`Revoking…` : gt`Revoke`}
          </Button>
        </div>
      </div>
      {isQrPanelOpen && qrPairingUrl !== null ? (
        <div
          id={qrPanelId}
          className="mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start sm:justify-between"
        >
          <div className="min-w-0 flex-1 space-y-3">
            {endpointCopyOptions.length > 1 ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  <T>Reach this machine via</T>
                </p>
                <ChoiceTileGroup
                  label={gt`Endpoint the pairing QR code and URL use`}
                  value={selectedQrOption?.id ?? null}
                  onValueChange={setQrEndpointId}
                  columns={1}
                >
                  {endpointCopyOptions.map((option) => (
                    <ChoiceTile
                      key={option.id}
                      value={option.id}
                      title={option.label}
                      detail={<span className="[overflow-wrap:anywhere]">{option.detail}</span>}
                    />
                  ))}
                </ChoiceTileGroup>
              </div>
            ) : null}
            <div className="flex items-center gap-2 rounded-lg border border-border/60 px-3 py-1.5">
              <SharedTooltipTrigger
                render={
                  <code
                    data-broadcast-private
                    className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
                  >
                    {qrPairingUrl}
                  </code>
                }
                label={qrPairingUrl}
              />
              <Button
                size="sm"
                variant="ghost"
                className="shrink-0"
                onClick={() => copyPairingValue(qrPairingUrl, copyKindForUrl(qrPairingUrl))}
              >
                {isLinkCopied ? <CheckIcon aria-hidden /> : null}
                {isLinkCopied ? gt`Copied` : gt`Copy link`}
              </Button>
            </div>
            <Button size="sm" variant="ghost" onClick={handleCopyCode}>
              {isCodeCopied ? <CheckIcon aria-hidden /> : null}
              {isCodeCopied ? gt`Copied` : gt`Copy code only`}
            </Button>
          </div>
          {canRenderQrForSelection ? (
            <div className="w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start">
              <QRCodeSvg
                value={qrPairingUrl}
                size={168}
                level="M"
                marginSize={1}
                title={gt`Pairing link. Scan to open on another device`}
              />
            </div>
          ) : (
            <div className="flex size-[192px] shrink-0 items-center justify-center self-center rounded-xl border border-border/50 p-4 sm:self-start">
              <p className="text-center text-xs text-muted-foreground">
                <T>
                  No QR for this endpoint. Another device scanning a loopback link would dial
                  itself; copy the URL for use on this machine instead.
                </T>
              </p>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
});

type PairingPreset = "standard" | "read-only" | "custom";

type CreatePairingLinkProps = {
  /** Opens the dialog for a new pairing link right away. */
  readonly initiallyOpen?: boolean;
  environmentId: EnvironmentId;
  /** `watched`: the dialog that made it stayed open, so nothing else is on screen by now. */
  onPairingLinkCreated: (result: AuthPairingCredentialResult, watched: boolean) => void;
  delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
};

export const CreatePairingLink = memo(function CreatePairingLink({
  environmentId,
  onPairingLinkCreated,
  delegatableScopes,
  initiallyOpen = false,
}: CreatePairingLinkProps) {
  const gt = useGT();
  const m = useMessages();
  const pairingDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    m,
  );
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [dialogOpen, setDialogOpen] = useState(initiallyOpen);
  const pairingDialogSessionRef = useRef(0);
  const [pairingLabel, setPairingLabel] = useState("");
  const [preset, setPreset] = useState<PairingPreset>("standard");
  const [pairingScopes, setPairingScopes] = useState<ReadonlyArray<AuthGrantScope>>([
    ...AuthStandardClientScopes,
  ]);
  const [createError, setCreateError] = useState<string | null>(null);
  const selectedScopes = selectedPairingScopes(pairingScopes, delegatableScopes);
  const [isCreatingPairingLink, setIsCreatingPairingLink] = useState(false);

  const choosePreset = (next: PairingPreset) => {
    setPreset(next);
    // Custom starts from whatever was picked before it.
    if (next !== "custom") setPairingScopes(pairingScopePreset(next, delegatableScopes));
  };

  const handlePairingDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (!open) {
      pairingDialogSessionRef.current += 1;
      setPairingLabel("");
      setCreateError(null);
      choosePreset("standard");
    }
  };

  const handleCreatePairingLink = async () => {
    if (
      selectedScopes.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selectedScopes.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    const dialogSession = pairingDialogSessionRef.current;
    setIsCreatingPairingLink(true);
    setCreateError(null);
    const trimmedLabel = pairingLabel.trim();
    const result = await createPairingCredential({
      environmentId,
      input: { ...(trimmedLabel ? { label: trimmedLabel } : {}), scopes: selectedScopes },
    });
    if (result._tag === "Success") {
      const watched = dialogSession === pairingDialogSessionRef.current;
      onPairingLinkCreated(result.value, watched);
      if (watched) handlePairingDialogOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to create pairing URL.`;
      if (dialogSession === pairingDialogSessionRef.current) {
        setCreateError(message);
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create pairing URL`,
            description: message,
          }),
        );
      }
    }
    setIsCreatingPairingLink(false);
  };

  const togglePairingScope = (scope: AuthGrantScope, checked: boolean) => {
    setPairingScopes((current) => togglePairingScopeSelection(current, scope, checked));
  };
  const warnings = selectedScopes.flatMap((scope) => pairingScopeWarning(scope, m) ?? []);

  return (
    <>
      {pairingDenial !== undefined ? (
        <ManagedControl reason={pairingDenial}>
          <Button size="sm" variant="outline" disabled>
            <PlusIcon />
            <T>Create link</T>
          </Button>
        </ManagedControl>
      ) : null}
      <Dialog
        open={dialogOpen && pairingDenial === undefined}
        onOpenChange={handlePairingDialogOpenChange}
      >
        {pairingDenial === undefined ? (
          <DialogTrigger
            render={
              <Button size="sm" variant="outline">
                <PlusIcon />
                <T>Create link</T>
              </Button>
            }
          />
        ) : null}
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Create pairing link</T>
            </DialogTitle>
            <DialogDescription>
              <T>A one-time link that lets another device connect to this environment.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-foreground">
                <T>Client label (optional)</T>
              </span>
              <Input
                data-broadcast-field
                value={pairingLabel}
                onChange={(event) => setPairingLabel(event.target.value)}
                placeholder={gt`e.g. Living room iPad`}
                disabled={isCreatingPairingLink}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  if (event.keyCode === 229) return;
                  event.preventDefault();
                  if (selectedScopes.length > 0) void handleCreatePairingLink();
                }}
              />
            </label>
            <section className="space-y-3">
              <h3 className="text-sm font-medium text-foreground">
                <T>Permissions</T>
              </h3>
              <ChoiceTileGroup
                label={gt`Permissions`}
                value={preset}
                onValueChange={choosePreset}
                columns={1}
                disabled={isCreatingPairingLink}
              >
                <ChoiceTile
                  value="standard"
                  title={gt({ context: "standard permission preset" })`Standard`}
                  detail={gt`Work with threads, files and terminals.`}
                />
                <ChoiceTile
                  value="read-only"
                  title={gt`Read only`}
                  detail={gt`Look, without changing anything.`}
                />
                <ChoiceTile
                  value="custom"
                  title={gt({ context: "permission preset picked by hand" })`Custom`}
                  detail={gt`Pick each permission.`}
                />
              </ChoiceTileGroup>
              {preset === "custom" ? (
                <SettingsInset divided scroll>
                  {PAIRING_SCOPE_OPTIONS.filter(({ scope }) =>
                    delegatableScopes.includes(scope),
                  ).map(({ scope, title, description }) => (
                    <label
                      key={scope}
                      className="flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors hover:bg-foreground/[0.03]"
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={pairingScopes.includes(scope)}
                        disabled={isCreatingPairingLink}
                        onCheckedChange={(checked) => togglePairingScope(scope, checked === true)}
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-foreground">
                          {m(title)}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {m(description)}
                        </span>
                      </span>
                    </label>
                  ))}
                </SettingsInset>
              ) : null}
              {selectedScopes.length === 0 ? (
                <FieldProblem>{gt`Select at least one permission.`}</FieldProblem>
              ) : null}
              {warnings.length > 0 ? (
                <SettingsNote tone="warning">
                  {warnings.map((warning) => (
                    <p key={warning}>{warning}</p>
                  ))}
                </SettingsNote>
              ) : null}
            </section>
            {createError === null ? null : (
              <SettingsNote tone="danger" title={gt`Could not create pairing URL`}>
                <p>{createError}</p>
              </SettingsNote>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={isCreatingPairingLink}
              onClick={() => handlePairingDialogOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              disabled={isCreatingPairingLink || selectedScopes.length === 0}
              onClick={() => void handleCreatePairingLink()}
            >
              {isCreatingPairingLink ? gt`Creating…` : gt`Create link`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});

type AdvertisedEndpointListRowProps = {
  endpoint: AdvertisedEndpoint;
  isDefault: boolean;
  onSetDefault: (endpoint: AdvertisedEndpoint) => void;
  onSetupTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  onDisableTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  isUpdatingTailscaleServe: boolean;
};

export const AdvertisedEndpointListRow = memo(function AdvertisedEndpointListRow({
  endpoint,
  isDefault,
  onSetDefault,
  onSetupTailscaleServe,
  onDisableTailscaleServe,
  isUpdatingTailscaleServe,
}: AdvertisedEndpointListRowProps) {
  const gt = useGT();
  const isAvailable = endpoint.status === "available";
  const needsTailscaleSetup = isTailscaleHttpsEndpoint(endpoint) && endpoint.status !== "available";
  const canDisableTailscaleServe =
    isTailscaleHttpsEndpoint(endpoint) && endpoint.status === "available";
  const shouldShowEndpointUrl = !needsTailscaleSetup;
  const m = useMessages();
  const remoteDenial = managedCapabilityDenial(usePrimaryManagedPolicy(), "remoteClients", m);
  return (
    <div className="px-3 py-2">
      <div className="flex min-h-7 min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-h-7 min-w-0 flex-1 items-center gap-3">
          <h3 className="shrink-0 text-sm leading-5 font-medium text-foreground">
            {endpoint.label}
          </h3>
          {shouldShowEndpointUrl ? (
            <SharedTooltipTrigger
              render={
                <p className="min-w-0 truncate text-xs leading-5 text-muted-foreground">
                  {endpoint.httpBaseUrl}
                </p>
              }
              label={endpoint.httpBaseUrl}
            />
          ) : null}
          {!isAvailable ? (
            <span className="shrink-0 text-xs text-muted-foreground">
              <T>Setup required</T>
            </span>
          ) : null}
        </div>
        <div className="ml-auto flex min-h-7 shrink-0 items-center justify-end gap-2">
          {isDefault ? (
            <span className="text-xs text-muted-foreground">
              {gt({ context: "default endpoint badge" })`Default`}
            </span>
          ) : null}
          {needsTailscaleSetup ? (
            <ManagedControl reason={remoteDenial}>
              <Button
                size="sm"
                variant="outline"
                onClick={() => onSetupTailscaleServe(endpoint)}
                disabled={isUpdatingTailscaleServe || remoteDenial !== undefined}
              >
                {isUpdatingTailscaleServe ? gt`Restarting…` : gt({ context: "verb" })`Setup`}
              </Button>
            </ManagedControl>
          ) : null}
          {canDisableTailscaleServe ? (
            <Button
              size="sm"
              variant="destructive-outline"
              onClick={() => onDisableTailscaleServe(endpoint)}
              disabled={isUpdatingTailscaleServe}
            >
              {isUpdatingTailscaleServe ? gt`Restarting…` : gt`Disable`}
            </Button>
          ) : null}
          {!needsTailscaleSetup && !isDefault ? (
            <Button size="sm" variant="outline" onClick={() => onSetDefault(endpoint)}>
              <T>Set as default</T>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

export function NetworkAccessDescription({
  endpoint,
  hiddenEndpointCount,
  expanded,
  onToggleExpanded,
  fallback,
}: {
  endpoint: AdvertisedEndpoint | null;
  hiddenEndpointCount: number;
  expanded: boolean;
  onToggleExpanded: () => void;
  fallback: ReactNode;
}) {
  const gt = useGT();
  if (!endpoint) {
    return fallback;
  }

  const summary = (
    <>
      <span className="min-w-0 truncate">{endpoint.httpBaseUrl}</span>
      {hiddenEndpointCount > 0 ? (
        <span className="shrink-0 text-xs font-medium">
          {expanded ? gt`Hide` : `+${hiddenEndpointCount}`}
        </span>
      ) : null}
    </>
  );

  return (
    <span className="inline-flex min-w-0 max-w-full items-baseline gap-1">
      <span className="shrink-0">
        <T>Reachable at</T>
      </span>
      {hiddenEndpointCount > 0 ? (
        <button
          type="button"
          className="inline-flex min-w-0 max-w-full items-baseline gap-2 border-b border-dotted border-muted-foreground/60 text-left text-muted-foreground underline-offset-4 hover:border-foreground hover:text-foreground"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
        >
          {summary}
        </button>
      ) : (
        <span className="inline-flex min-w-0 max-w-full items-baseline gap-2">{summary}</span>
      )}
    </span>
  );
}
