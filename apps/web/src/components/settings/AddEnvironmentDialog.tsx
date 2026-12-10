import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { pipe } from "effect/Function";
import { ChevronsLeftRightEllipsisIcon, PlusIcon, TerminalIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import {
  type ConnectionOnboarding,
  normalizeGatewayOrigin,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";

import { cn } from "../../lib/utils";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import { Input } from "../ui/input";
import { CommandShortcut } from "../ui/command";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { AnimatedHeight } from "../AnimatedHeight";
import { environmentCatalog } from "~/connection/catalog";
import {
  beginGatewaySignIn as beginGatewaySignInAtom,
  cancelGatewaySignIn as cancelGatewaySignInAtom,
  completeGatewaySignIn as completeGatewaySignInAtom,
  connectPairing as connectPairingAtom,
  connectSshEnvironment as connectSshEnvironmentAtom,
} from "~/connection/onboarding";
import { useEnvironmentQuery } from "~/state/query";
import { requestConfirmDialog } from "~/confirmDialog";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { useAtomCommand } from "../../state/use-atom-command";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import {
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  parseRemotePairingFields,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SetupChecklist } from "./SetupChecklist";

/** Where adding a machine by its address has got to. */
type RemoteStep =
  | { readonly kind: "address" }
  /** The machine wants a pairing code. `reached` is its own name, when it answered. */
  | { readonly kind: "code"; readonly reached?: string }
  /** The machine sits behind a company gateway, and its sign-in is done. */
  | {
      readonly kind: "gateway";
      readonly signIn: ConnectionOnboarding.GatewaySignIn;
      /** Pairing with a code, where the machine would also take the company account. */
      readonly withCode: boolean;
    };

const SSH_PROTOCOL_NAME = "SSH";
const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

export function AddEnvironmentDialog({
  open,
  prefill = null,
  routeTarget,
  error,
  savedEnvironments,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  /** A machine the user chose elsewhere to pair with; they supply only the pairing code. */
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly routeTarget: EnvironmentPresentation | null;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });
  const beginGatewaySignIn = useAtomCommand(beginGatewaySignInAtom, { reportFailure: false });
  const completeGatewaySignIn = useAtomCommand(completeGatewaySignInAtom, {
    reportFailure: false,
  });
  const cancelGatewaySignIn = useAtomCommand(cancelGatewaySignInAtom, { reportFailure: false });
  // Only the desktop app can keep a company sign-in apart from everything else it loads.
  const canSignIn = desktopBridge?.gateway !== undefined;
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const relayDiscoveryState = useRelayEnvironmentDiscovery();
  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      const profile = environment.entry.profile;
      if (
        environment.entry.target._tag !== "SshConnectionTarget" ||
        Option.isNone(profile) ||
        profile.value._tag !== "SshConnectionProfile"
      ) {
        continue;
      }
      const target = profile.value.target;
      keys.add(target.alias);
      keys.add(formatDesktopSshTarget(target));
    }
    return keys;
  })();
  const [savedBackendMode, setSavedBackendMode] = useState<"remote" | "ssh">("remote");
  const [savedBackendHost, setSavedBackendHost] = useState(prefill?.host ?? "");
  const [savedBackendPairingCode, setSavedBackendPairingCode] = useState("");
  // A machine chosen elsewhere is already known, so only its pairing code is asked for. One
  // behind a gateway is reached through its sign-in first, which the address step starts.
  const initialRemoteStep: RemoteStep =
    prefill && prefill.gateway === undefined ? { kind: "code" } : { kind: "address" };
  const [remoteStep, setRemoteStep] = useState<RemoteStep>(initialRemoteStep);
  // A pairing link the gateway stopped. Its code is kept here, never in the sign-in's address.
  const [signInOffered, setSignInOffered] = useState(false);
  const [savedBackendSshHost, setSavedBackendSshHost] = useState("");
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState("");
  const [savedBackendSshPort, setSavedBackendSshPort] = useState("");
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  // Closing the dialog ends a sign-in that is still starting, and its window with it. One that
  // is being saved runs on: it owns its sign-in until it has saved the route or failed to.
  const signInStartRef = useRef<AbortController | null>(null);
  const signInSavingRef = useRef(false);
  const isSshDiscoveryActive = desktopBridge !== undefined && open && savedBackendMode === "ssh";
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  // The discovery atom is kept alive across dialog opens, so re-read SSH config
  // each time the SSH tab is shown; stale hosts stay visible while it refreshes.
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the SSH tab is shown
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);
  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(
    unsavedDiscoveredSshHosts,
    savedBackendSshHost,
  );
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);
  // `signInSaved`: the sign-in on screen now belongs to a saved route and must be kept.
  const handleOpenChange = (nextOpen: boolean, signInSaved = false) => {
    if (!nextOpen) {
      savedBackendSessionRef.current += 1;
      signInStartRef.current?.abort();
      leaveRemoteStep(signInSaved);
      setSavedBackendMode("remote");
      setSavedBackendHost(prefill?.host ?? "");
      setSavedBackendPairingCode("");
      setSavedBackendSshHost("");
      setSavedBackendSshUsername("");
      setSavedBackendSshPort("");
    }
    onOpenChange(nextOpen);
  };
  /** Back to the start, forgetting a sign-in that was not finished. */
  function leaveRemoteStep(signInSaved = false) {
    if (remoteStep.kind === "gateway" && !signInSaved && !signInSavingRef.current) {
      void cancelGatewaySignIn(remoteStep.signIn);
    }
    setRemoteStep(initialRemoteStep);
    setSignInOffered(false);
  }
  // Leaving the page takes the dialog away without closing it, so the same is done here.
  const releaseUnfinishedSignIn = useEffectEvent(() => {
    // Counts as closing, so a save still running gives its sign-in up if it does not save.
    savedBackendSessionRef.current += 1;
    signInStartRef.current?.abort();
    if (remoteStep.kind === "gateway" && !signInSavingRef.current) {
      void cancelGatewaySignIn(remoteStep.signIn);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends a sign-in the host still holds when the dialog unmounts without being closed
  useEffect(() => () => releaseUnfinishedSignIn(), []);
  const connectSavedBackendSshTarget = async (target: DesktopSshEnvironmentTarget) => {
    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const expected = routeTarget ?? prefill;
    const result = await connectSshEnvironment({
      target,
      label: "",
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (session === savedBackendSessionRef.current && !isAtomCommandInterrupted(result)) {
        pipe(squashAtomCommandFailure(result), formatDesktopSshConnectionError, onErrorChange);
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: routeTarget ? gt`Route added` : gt`Environment connected`,
      description: routeTarget
        ? gt`${{ environment: routeTarget.label }} can now be reached over SSH ${{ host: target.alias }}.`
        : gt`${{ host: target.alias }} is ready over an SSH-managed tunnel.`,
    });
    setIsAddingSavedBackend(false);
  };

  const handleAddSavedBackend = async () => {
    if (savedBackendMode === "ssh") {
      let target: DesktopSshEnvironmentTarget;
      try {
        target = parseManualDesktopSshTarget({
          host: savedBackendSshHost,
          username: savedBackendSshUsername,
          port: savedBackendSshPort,
        });
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error));
        return;
      }

      await connectSavedBackendSshTarget(target);
      return;
    }

    await continueRemote();
  };

  const remoteFailureMessage = (cause: unknown) =>
    cause instanceof Error
      ? (thrownErrorMessage(cause, m) ?? cause.message)
      : gt`Failed to add backend.`;
  const reportRemoteFailure = (cause: unknown) => {
    const message = remoteFailureMessage(cause);
    onErrorChange(message);
    toastManager.add(
      stackedThreadToast({ type: "error", title: gt`Could not add backend`, description: message }),
    );
  };
  const finishRemote = (signInSaved = false) => {
    handleOpenChange(false, signInSaved);
    toastManager.add(
      routeTarget
        ? {
            type: "success",
            title: gt`Route added`,
            description: gt`${{ environment: routeTarget.label }} now has another way to connect.`,
          }
        : prefill?.gateway !== undefined
          ? { type: "success", title: gt`Signed in to ${{ environment: prefill.label }}` }
          : {
              type: "success",
              title: gt`Backend added`,
              description: gt`The environment is saved and will reconnect on app startup.`,
            },
    );
  };
  const expectedEnvironment = () => {
    const expected = routeTarget ?? prefill;
    return expected ? { expectedEnvironmentId: expected.environmentId } : {};
  };

  /**
   * Pairs with a code at an address nothing stands in front of. `refused` is the machine or
   * whatever answered for it saying no. `stopped` is an attempt that never got that far.
   */
  const pairWithCode = async (fields: { readonly host: string; readonly pairingCode: string }) => {
    let input: ReturnType<typeof parseRemotePairingFields>;
    try {
      input = parseRemotePairingFields(fields);
    } catch (cause) {
      reportRemoteFailure(cause);
      return "stopped" as const;
    }
    const session = savedBackendSessionRef.current;
    const result = await connectPairing({ ...input, ...expectedEnvironment() });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return "stopped" as const;
      reportRemoteFailure(squashAtomCommandFailure(result));
      return "refused" as const;
    }
    if (session === savedBackendSessionRef.current) finishRemote();
    return "paired" as const;
  };

  /** Reaches the address through its gateway, showing the company's sign-in if it asks. */
  const signInAt = async (host: string) => {
    const session = savedBackendSessionRef.current;
    const start = new AbortController();
    signInStartRef.current = start;
    const result = await beginGatewaySignIn(
      { host, ...expectedEnvironment() },
      { signal: start.signal },
    );
    if (session !== savedBackendSessionRef.current) {
      if (result._tag === "Success" && Option.isSome(result.value)) {
        void cancelGatewaySignIn(result.value.value);
      }
      return undefined;
    }
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return undefined;
      const cause = squashAtomCommandFailure(result);
      // Nothing answered over HTTPS. A machine on this network may still pair with a code.
      if (cause instanceof Error && "_tag" in cause && cause._tag === "ConnectionTransientError") {
        return "unreached" as const;
      }
      reportRemoteFailure(cause);
      return undefined;
    }
    return Option.getOrUndefined(result.value);
  };

  /** One press of the button: the next thing this address needs. */
  const advanceRemote = async () => {
    if (remoteStep.kind === "gateway") {
      const { signIn } = remoteStep;
      const pairingCode = savedBackendPairingCode.trim();
      if (remoteStep.withCode && pairingCode === "") {
        onErrorChange(gt`Enter a pairing code.`);
        return;
      }
      const session = savedBackendSessionRef.current;
      const grant = remoteStep.withCode
        ? ({ kind: "pairing", pairingCode } as const)
        : ({ kind: "proxy" } as const);
      signInSavingRef.current = true;
      // Whoever chose Switch account has already been told what it clears.
      let result = await completeGatewaySignIn({
        signIn,
        grant,
        acceptAnotherAccount: prefill?.gateway === "switch-account",
      });
      // Someone else is signed in on this machine here. Taking it over clears what this
      // device stored for them, so that is asked first.
      if (result._tag === "Success" && Option.isNone(result.value)) {
        const confirmed = await requestConfirmDialog(
          gt`Use ${{ environment: signIn.label }} as a different account?
You signed in as someone else. What this device stored for the last account is cleared.`,
        );
        if (confirmed !== true) {
          signInSavingRef.current = false;
          // Gone meanwhile, the dialog cannot offer this sign-in again.
          if (session !== savedBackendSessionRef.current) void cancelGatewaySignIn(signIn);
          return;
        }
        result = await completeGatewaySignIn({ signIn, grant, acceptAnotherAccount: true });
      }
      signInSavingRef.current = false;
      const dialogClosed = session !== savedBackendSessionRef.current;
      if (result._tag === "Failure") {
        // Closed meanwhile, nobody is left to try again with this sign-in.
        if (dialogClosed) void cancelGatewaySignIn(signIn);
        else if (!isAtomCommandInterrupted(result)) {
          reportRemoteFailure(squashAtomCommandFailure(result));
        }
        return;
      }
      if (!dialogClosed) finishRemote(true);
      return;
    }
    const pairingLink = parsePairingUrlFields(savedBackendHost);
    if (remoteStep.kind === "code" || pairingLink !== null) {
      if (pairingLink === null && savedBackendPairingCode.trim() === "") {
        onErrorChange(gt`Enter a pairing code.`);
        return;
      }
      const session = savedBackendSessionRef.current;
      const outcome = await pairWithCode({
        host: savedBackendHost,
        pairingCode: savedBackendPairingCode,
      });
      // A gateway in front of the machine stops a pairing link before the machine sees it.
      if (
        outcome === "refused" &&
        pairingLink !== null &&
        canSignIn &&
        session === savedBackendSessionRef.current
      ) {
        setSignInOffered(true);
      }
      return;
    }
    const host = savedBackendHost.trim();
    if (host === "") {
      onErrorChange(gt`Enter the machine's address.`);
      return;
    }
    if (!canSignIn || Option.isNone(normalizeGatewayOrigin(host))) {
      setRemoteStep({ kind: "code" });
      return;
    }
    const signIn = await signInAt(host);
    if (signIn === undefined) return;
    if (signIn === "unreached") {
      setRemoteStep({ kind: "code" });
    } else if (!signIn.signedIn) {
      // The machine answered by itself: no gateway, so an ordinary pairing reaches it.
      void cancelGatewaySignIn(signIn);
      setRemoteStep({ kind: "code", reached: signIn.label });
    } else {
      // Whoever came to pair again is asked for a code wherever the machine takes one.
      const withCode =
        signIn.proxySignIn === "none" ||
        (prefill?.gateway === "pair-again" && signIn.proxySignIn === "optional");
      setRemoteStep({ kind: "gateway", signIn, withCode });
    }
  };
  // No `finally` here: React Compiler does not compile one without a `catch`.
  const continueRemote = async () => {
    if (isAddingSavedBackend) return;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    await advanceRemote().catch(reportRemoteFailure);
    setIsAddingSavedBackend(false);
  };

  /** After a gateway stopped a pairing link: signs in, then offers the code that was held. */
  const signInToContinue = async () => {
    const pairingLink = parsePairingUrlFields(savedBackendHost);
    if (pairingLink === null || isAddingSavedBackend) return;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const resume = async () => {
      const signIn = await signInAt(pairingLink.host);
      if (signIn === undefined || signIn === "unreached") return;
      if (!signIn.signedIn) {
        // Nothing stands in front of this machine. It refused the link's code, and a new one
        // from it is what works.
        void cancelGatewaySignIn(signIn);
        setSignInOffered(false);
        setSavedBackendHost(pairingLink.host);
        setSavedBackendPairingCode("");
        setRemoteStep({ kind: "code", reached: signIn.label });
        return;
      }
      setSignInOffered(false);
      setSavedBackendHost(pairingLink.host);
      // Where the organization requires sign-in, the code is of no use and is dropped.
      const withCode = signIn.proxySignIn !== "required";
      setSavedBackendPairingCode(withCode ? pairingLink.pairingCode : "");
      setRemoteStep({ kind: "gateway", signIn, withCode });
    };
    await resume().catch(reportRemoteFailure);
    setIsAddingSavedBackend(false);
  };

  const handleSavedBackendSshFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && savedBackendSshHost.trim().length > 0) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isAddingSavedBackend || !desktopBridge) return;

    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    setSavedBackendSshHost(target.alias);
    let resolved: DesktopSshEnvironmentTarget;
    try {
      resolved = await desktopBridge.resolveSshHost(target.alias);
    } catch (error) {
      if (session === savedBackendSessionRef.current) {
        onErrorChange(formatDesktopSshConnectionError(error));
      }
      setIsAddingSavedBackend(false);
      return;
    }
    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    if (target.port !== null) resolved = { ...resolved, port: target.port };
    setSavedBackendSshUsername(resolved.username ?? "");
    setSavedBackendSshPort(resolved.port === null ? "" : String(resolved.port));
    await connectSavedBackendSshTarget(resolved);
  };

  const handleSavedBackendSshHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isSshHostPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isSshHostPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlightedSshHost =
      isSshHostPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlightedSshHost &&
      event.key === "Enter" &&
      savedBackendSshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSavedBackendHostChange = (value: string) => {
    // Another address is another machine: what was learned about the last one no longer holds.
    // A code carried over from a pairing link belonged to that machine too.
    if (remoteStep.kind !== "address" && (prefill === null || prefill.host === null)) {
      leaveRemoteStep();
      setSavedBackendPairingCode("");
    }
    setSignInOffered(false);
    onErrorChange(null);
    setSavedBackendHost(value);
  };
  const renderConnectionModeCard = (input: {
    readonly mode: "remote" | "ssh";
    readonly title: string;
    readonly description: string;
    readonly icon?: ReactNode;
  }) => {
    const selected = savedBackendMode === input.mode;
    return (
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "group flex min-h-24 items-start gap-3 rounded-lg border p-4 text-left",
          selected ? "border-primary/50 bg-primary/5" : "border-border/60 hover:bg-muted/40",
        )}
        disabled={isAddingSavedBackend}
        onClick={() => {
          if (!selected) onErrorChange(null);
          setSavedBackendMode(input.mode);
        }}
      >
        {input.icon ? (
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
              selected
                ? "border-primary/30 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground group-hover:text-foreground",
            )}
          >
            {input.icon}
          </span>
        ) : null}
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">{input.title}</span>
          <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
            {input.description}
          </span>
        </span>
      </button>
    );
  };

  const remoteHost = URL.parse(
    remoteStep.kind === "gateway" ? remoteStep.signIn.httpBaseUrl : "",
  )?.host;
  const needsNewerApp =
    remoteStep.kind === "gateway" && remoteStep.signIn.proxySignIn === "update-needed";
  const asksForCode =
    remoteStep.kind === "code" || (remoteStep.kind === "gateway" && remoteStep.withCode);
  const renderRemoteFields = () => (
    <div className="space-y-3">
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Address or pairing link</T>
        </span>
        <Input
          value={savedBackendHost}
          onChange={(event) => handleSavedBackendHostChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && remoteStep.kind === "address") {
              event.preventDefault();
              void handleAddSavedBackend();
            }
          }}
          placeholder="box.example.com"
          disabled={isAddingSavedBackend || (prefill !== null && prefill.host !== null)}
          spellCheck={false}
        />
      </label>
      {remoteStep.kind === "address" && !error ? (
        <p className="text-2xs text-muted-foreground">
          <T>T3 Code checks the address and asks only for what this machine needs.</T>
        </p>
      ) : (
        <SetupChecklist.Root>
          {remoteStep.kind === "gateway" ? (
            <SetupChecklist.Item state="done">
              <T>Company sign-in</T>
            </SetupChecklist.Item>
          ) : null}
          {remoteStep.kind === "gateway" ? (
            <SetupChecklist.Item state="done" detail={remoteHost}>
              {gt`Reached ${{ machine: remoteStep.signIn.label }}`}
            </SetupChecklist.Item>
          ) : remoteStep.kind === "code" && remoteStep.reached !== undefined ? (
            <SetupChecklist.Item state="done">
              {gt`Reached ${{ machine: remoteStep.reached }}`}
            </SetupChecklist.Item>
          ) : null}
          {needsNewerApp ? (
            <SetupChecklist.Item state="problem">
              <T>This machine needs a newer T3 Code to sign in. Update the app.</T>
            </SetupChecklist.Item>
          ) : asksForCode ? (
            <SetupChecklist.Item state="current">
              <T>Pairing code needed</T>
            </SetupChecklist.Item>
          ) : remoteStep.kind === "gateway" ? (
            <SetupChecklist.Item state="done">
              <T>Signs you in with your company account</T>
            </SetupChecklist.Item>
          ) : null}
          {error ? <SetupChecklist.Item state="problem">{error}</SetupChecklist.Item> : null}
        </SetupChecklist.Root>
      )}
      {asksForCode && !needsNewerApp ? (
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            value={savedBackendPairingCode}
            onChange={(event) => setSavedBackendPairingCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void handleAddSavedBackend();
              }
            }}
            placeholder={gt`Paste the code from this machine`}
            disabled={isAddingSavedBackend}
            spellCheck={false}
            autoFocus
          />
        </label>
      ) : null}
    </div>
  );
  const relayRouteOffer =
    routeTarget !== null &&
    !routeTarget.relayManaged &&
    relayDiscoveryState.environments.has(routeTarget.environmentId)
      ? relayDiscoveryState.environments.get(routeTarget.environmentId)!.environment
      : null;
  const addRelayRoute = async () => {
    if (relayRouteOffer === null || routeTarget === null) return;
    setIsAddingSavedBackend(true);
    const result = await registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: relayRouteOffer.environmentId,
          label: routeTarget.label,
        }),
      }),
    );
    setIsAddingSavedBackend(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        onErrorChange(
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Could not add the route.`,
        );
      }
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: gt`Route added`,
      description: gt`${{ environment: routeTarget.label }} falls back to T3 Connect when its other routes are unreachable.`,
    });
  };
  const renderRemoteModeBody = () => (
    <div className="space-y-4">
      {relayRouteOffer !== null ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <p className="text-xs text-muted-foreground">
            <T>This machine is on your T3 Connect account. Use it as a fallback route.</T>
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={isAddingSavedBackend}
            onClick={() => void addRelayRoute()}
          >
            <T>Add T3 Connect</T>
          </Button>
        </div>
      ) : null}
      {renderRemoteFields()}
      {remoteStep.kind === "gateway" && remoteStep.signIn.proxySignIn === "optional" ? (
        <Button
          variant="link"
          size="compact"
          disabled={isAddingSavedBackend}
          onClick={() => {
            onErrorChange(null);
            setRemoteStep({ ...remoteStep, withCode: !remoteStep.withCode });
          }}
        >
          {remoteStep.withCode
            ? gt`Use your company account instead`
            : gt`Use a pairing code instead`}
        </Button>
      ) : null}
      <div className="grid auto-cols-fr grid-flow-col gap-2">
        {signInOffered ? (
          <Button
            variant="outline"
            disabled={isAddingSavedBackend}
            onClick={() => void signInToContinue()}
          >
            <T>Sign in to continue</T>
          </Button>
        ) : null}
        <Button
          variant="outline"
          disabled={isAddingSavedBackend || needsNewerApp}
          onClick={() => void handleAddSavedBackend()}
        >
          {remoteStep.kind === "address" && parsePairingUrlFields(savedBackendHost) === null
            ? isAddingSavedBackend
              ? gt`Checking…`
              : gt`Continue`
            : asksForCode || remoteStep.kind === "address"
              ? isAddingSavedBackend
                ? gt`Pairing…`
                : gt`Pair`
              : isAddingSavedBackend
                ? gt`Connecting…`
                : gt`Connect`}
        </Button>
      </div>
    </div>
  );
  const renderSshFields = () => (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="block">
          <label
            htmlFor="saved-backend-ssh-host"
            className="mb-1.5 block text-xs font-medium text-foreground"
          >
            <T>SSH host or alias</T>
          </label>
          <Autocomplete
            items={filteredDiscoveredSshHosts}
            itemToStringValue={sshHostSuggestionValue}
            mode="none"
            openOnInputClick
            open={sshHostSuggestionsOpen}
            onOpenChange={setSshHostSuggestionsOpen}
            onItemHighlighted={(target) => {
              highlightedSshHostRef.current = target;
            }}
            value={savedBackendSshHost}
            onValueChange={(value, eventDetails) => {
              setSavedBackendSshHost(value);
              if (eventDetails.reason !== "item-press") return;

              const target = filteredDiscoveredSshHosts.find(
                (host) => sshHostSuggestionValue(host) === value,
              );
              if (target) void handleSelectSshHostSuggestion(target);
            }}
          >
            <AutocompleteInput
              id="saved-backend-ssh-host"
              onKeyDown={handleSavedBackendSshHostKeyDown}
              placeholder={gt`Search hosts or type devbox`}
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
            {hasSshHostSuggestionContent ? (
              <AutocompletePopup>
                {isLoadingDiscoveredSshHosts ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    <T>Loading hosts…</T>
                  </div>
                ) : filteredDiscoveredSshHosts.length > 0 ? (
                  <AutocompleteList scrollAreaClassName="max-h-72">
                    {filteredDiscoveredSshHosts.map((target, index) => {
                      const address = formatDesktopSshTarget(target);
                      const shortcutCommand = index < 9 ? threadJumpCommandForIndex(index) : null;
                      const shortcutLabel = shortcutCommand
                        ? shortcutLabelForCommand(keybindings, shortcutCommand, navigator.platform)
                        : null;
                      return (
                        <AutocompleteItem
                          key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                          value={target}
                          className="h-8 min-h-8 whitespace-nowrap"
                        >
                          <span className="min-w-0 truncate text-sm font-medium">
                            {target.alias}
                          </span>
                          {address !== target.alias ? (
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {address}
                            </span>
                          ) : (
                            <span className="flex-1" />
                          )}
                          {shortcutLabel ? (
                            <CommandShortcut className="shrink-0">{shortcutLabel}</CommandShortcut>
                          ) : null}
                        </AutocompleteItem>
                      );
                    })}
                  </AutocompleteList>
                ) : (
                  <AutocompleteEmpty className="break-all">
                    <T>
                      No hosts match "<Var>{savedBackendSshHost.trim()}</Var>".
                    </T>
                  </AutocompleteEmpty>
                )}
              </AutocompletePopup>
            ) : null}
          </Autocomplete>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Username</T>
            </span>
            <Input
              value={savedBackendSshUsername}
              onChange={(event) => setSavedBackendSshUsername(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="root"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Port</T>
            </span>
            <Input
              value={savedBackendSshPort}
              onChange={(event) => setSavedBackendSshPort(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="22"
              inputMode="numeric"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
        </div>
        {error || discoveredSshHostsError ? (
          <Alert variant="error">
            <AlertDescription>{error ?? discoveredSshHostsError}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          variant="outline"
          className="w-full"
          disabled={isAddingSavedBackend}
          onClick={() => void handleAddSavedBackend()}
        >
          <PlusIcon className="size-3.5" />
          {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
        </Button>
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => handleOpenChange(nextOpen)}>
      <SharedTooltipTrigger
        render={
          <DialogTrigger
            render={
              <Button size="xs" variant="ghost-muted" aria-label={gt`Add environment`}>
                <PlusIcon className="size-3" />
                <span>
                  <T>Add environment</T>
                </span>
              </Button>
            }
          />
        }
        label={
          <>
            <T>Add environment</T>
          </>
        }
      />
      <DialogPopup className="max-h-[80dvh] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {routeTarget
              ? gt`Add a route to ${{ environment: routeTarget.label }}`
              : prefill
                ? gt`Connect to ${{ environment: prefill.label }}`
                : gt`Add Environment`}
          </DialogTitle>
          <DialogDescription>
            {routeTarget
              ? gt`Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.`
              : prefill?.gateway === "switch-account"
                ? gt`Sign in as another account. What this device stored for the current one is cleared.`
                : prefill?.gateway !== undefined
                  ? gt`Sign in through your organization to reach this machine again.`
                  : prefill
                    ? gt`Create a pairing code on ${{ environment: prefill.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                    : gt`Pair another environment to this client.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              {renderConnectionModeCard({
                mode: "remote",
                title: gt`Remote link`,
                description: gt`An address or a pairing link.`,
                icon: <ChevronsLeftRightEllipsisIcon aria-hidden className="size-4" />,
              })}
              {desktopBridge
                ? renderConnectionModeCard({
                    mode: "ssh",
                    title: SSH_PROTOCOL_NAME,
                    description: gt`Use local SSH config, agent, and tunnels for the backend.`,
                    icon: <TerminalIcon aria-hidden className="size-4" />,
                  })
                : null}
            </div>
            <AnimatedHeight>
              {savedBackendMode === "ssh" ? renderSshFields() : renderRemoteModeBody()}
            </AnimatedHeight>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
