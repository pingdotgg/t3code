import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { LinkIcon, TerminalIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import type { DesktopDiscoveredSshHost, DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";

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
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { AnimatedHeight } from "../AnimatedHeight";
import { environmentCatalog } from "~/connection/catalog";
import {
  connectPairing as connectPairingAtom,
  connectSshEnvironment as connectSshEnvironmentAtom,
} from "~/connection/onboarding";
import { useEnvironmentQuery } from "~/state/query";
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
import { ChoiceTile, ChoiceTileGroup } from "./ChoiceTile";
import { SettingsNote } from "./SettingsNote";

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
  const m = useMessages();
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });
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
  const [savedBackendSshHost, setSavedBackendSshHost] = useState("");
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState("");
  const [savedBackendSshPort, setSavedBackendSshPort] = useState("");
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  const remoteFormId = useId();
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
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      savedBackendSessionRef.current += 1;
      setSavedBackendMode("remote");
      setSavedBackendHost(prefill?.host ?? "");
      setSavedBackendPairingCode("");
      setSavedBackendSshHost("");
      setSavedBackendSshUsername("");
      setSavedBackendSshPort("");
    }
    onOpenChange(nextOpen);
  };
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
        onErrorChange(formatDesktopSshConnectionError(squashAtomCommandFailure(result), m));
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
        target = parseManualDesktopSshTarget(
          {
            host: savedBackendSshHost,
            username: savedBackendSshUsername,
            port: savedBackendSshPort,
          },
          m,
        );
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
        return;
      }

      await connectSavedBackendSshTarget(target);
      return;
    }

    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const session = savedBackendSessionRef.current;
    let remotePairingInput: ReturnType<typeof parseRemotePairingFields>;
    try {
      remotePairingInput = parseRemotePairingFields(
        {
          host: savedBackendHost,
          pairingCode: savedBackendPairingCode,
        },
        m,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to add backend.`;
      onErrorChange(message);
      setIsAddingSavedBackend(false);
      return;
    }

    const expected = routeTarget ?? prefill;
    const result = await connectPairing({
      ...remotePairingInput,
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const message =
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to add backend.`;
        if (session === savedBackendSessionRef.current) {
          onErrorChange(message);
        } else {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not add backend`,
              description: message,
            }),
          );
        }
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add(
      routeTarget
        ? {
            type: "success",
            title: gt`Route added`,
            description: gt`${{ environment: routeTarget.label }} now has another way to connect.`,
          }
        : {
            type: "success",
            title: gt`Backend added`,
            description: gt`The environment is saved and will reconnect on app startup.`,
          },
    );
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
        onErrorChange(formatDesktopSshConnectionError(error, m));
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
    const parsedPairingUrl = parsePairingUrlFields(value);
    if (parsedPairingUrl) {
      setSavedBackendHost(parsedPairingUrl.host);
      setSavedBackendPairingCode(parsedPairingUrl.pairingCode);
      return;
    }
    setSavedBackendHost(value);
  };
  const renderRemoteFields = () => (
    <form
      id={remoteFormId}
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!isAddingSavedBackend) void handleAddSavedBackend();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium text-foreground">
            <T>Host</T>
          </span>
          <Input
            dir="ltr"
            value={savedBackendHost}
            onChange={(event) => handleSavedBackendHostChange(event.target.value)}
            placeholder="backend.example.com"
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            data-broadcast-field
            value={savedBackendPairingCode}
            onChange={(event) => setSavedBackendPairingCode(event.target.value)}
            placeholder={gt`PAIRCODE`}
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Paste a full pairing URL as the host to fill in both.</T>
      </p>
    </form>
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
        <SettingsNote
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={isAddingSavedBackend}
              onClick={() => void addRelayRoute()}
            >
              <T>Add T3 Connect</T>
            </Button>
          }
        >
          <T>This machine is on your T3 Connect account. Use it as a fallback route.</T>
        </SettingsNote>
      ) : null}
      {renderRemoteFields()}
    </div>
  );
  const renderSshFields = () => (
    <div className="space-y-4">
      <div className="block">
        <label
          htmlFor="saved-backend-ssh-host"
          className="mb-1.5 block text-sm font-medium text-foreground"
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
                        <span className="min-w-0 truncate text-sm font-medium">{target.alias}</span>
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
      <div className="space-y-3 border-t border-foreground/10 pt-4">
        <p className="text-xs text-muted-foreground">
          <T>Optional. Leave empty to use your SSH config.</T>
        </p>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-foreground">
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
            <span className="mb-1.5 block text-sm font-medium text-foreground">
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
      </div>
    </div>
  );

  const shownError = error ?? (savedBackendMode === "ssh" ? discoveredSshHostsError : null);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {routeTarget
              ? gt`Add a route to ${{ environment: routeTarget.label }}`
              : prefill
                ? gt`Connect to ${{ environment: prefill.label }}`
                : gt`Add environment`}
          </DialogTitle>
          <DialogDescription>
            {routeTarget
              ? gt`Pair this machine again over another address, such as its Tailscale name.`
              : prefill
                ? gt`Create a pairing code on ${{ environment: prefill.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                : savedBackendMode === "ssh"
                  ? gt`Connect to a machine you can already reach over SSH.`
                  : gt`Create a pairing link on the other machine, then enter it here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {desktopBridge ? (
              <div className="space-y-2">
                <p aria-hidden className="text-sm font-medium text-foreground">
                  <T>How to connect</T>
                </p>
                <ChoiceTileGroup
                  label={gt`How to connect`}
                  value={savedBackendMode}
                  disabled={isAddingSavedBackend}
                  onValueChange={(mode) => {
                    onErrorChange(null);
                    setSavedBackendMode(mode);
                  }}
                >
                  <ChoiceTile
                    value="remote"
                    icon={<LinkIcon aria-hidden />}
                    title={gt`Remote link`}
                    detail={gt`A host and a pairing code.`}
                  />
                  <ChoiceTile
                    value="ssh"
                    icon={<TerminalIcon aria-hidden />}
                    title={SSH_PROTOCOL_NAME}
                    detail={gt`Your SSH config, agent and tunnels.`}
                  />
                </ChoiceTileGroup>
              </div>
            ) : null}
            <AnimatedHeight>
              {savedBackendMode === "ssh" ? renderSshFields() : renderRemoteModeBody()}
            </AnimatedHeight>
            {shownError ? (
              <SettingsNote tone="danger">
                <p>{shownError}</p>
              </SettingsNote>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="ghost" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            disabled={isAddingSavedBackend}
            {...(savedBackendMode === "ssh"
              ? { type: "button" as const, onClick: () => void handleAddSavedBackend() }
              : { type: "submit" as const, form: remoteFormId })}
          >
            {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
