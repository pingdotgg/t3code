import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  type LinkPairing,
  linkDestination,
  linkPairingNotice,
} from "@t2code/client-runtime/link-request";
import { T, useGT, useMessages } from "gt-react";
import { CloudOffIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { retryClerkLoad } from "../clerk/clerkLoadFailure";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const T3_CONNECT_NAME = "T3 Connect";

/**
 * Shown wherever a link goes to an address this app does not already have for a
 * machine, with where that address leads.
 */
export function LinkAddressWarning({ address }: { readonly address: string }) {
  return (
    <Alert variant="warning">
      <AlertTitle>
        <T>Check this address</T>
      </AlertTitle>
      <AlertDescription>
        <T>
          This app cannot confirm it is one of your machines. The pairing code you paste is sent
          there.
        </T>
        <span className="block break-all">{linkDestination(address)}</span>
      </AlertDescription>
    </Alert>
  );
}

/**
 * Shown in place of the pairing code field while this app cannot create the code on a saved
 * machine yet. Reconnect uses the same actions as the machine's own connection controls.
 */
export function LinkPairingWait({
  machine,
  pairing,
  disabled,
  onUseCode,
}: {
  readonly machine: LinkableMachine;
  readonly pairing: Extract<LinkPairing, { kind: "checking" | "unavailable" }>;
  readonly disabled: boolean;
  /** Left out where a code could not be used yet, such as before an address is known. */
  readonly onUseCode?: () => void;
}) {
  const messages = useMessages();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled);
  const notice = linkPairingNotice(pairing, machine, messages);
  const disabledTarget = pairing.kind === "unavailable" && pairing.reason === "disabled";
  const signInMissing = !disabledTarget && machine.saved?.connection.signInMissing === true;
  const reconnect = () =>
    // A retry does nothing while the environment is switched off.
    machine.saved?.enabled === false
      ? setEnabled({ environmentId: machine.environmentId, enabled: true })
      : retryNow(machine.environmentId);
  return (
    <div className="space-y-1.5">
      <Alert variant={pairing.kind === "unavailable" ? "warning" : "default"} role="status">
        {pairing.kind === "unavailable" ? <CloudOffIcon aria-hidden /> : null}
        <AlertTitle>{notice.title}</AlertTitle>
        {notice.detail === null ? null : <AlertDescription>{notice.detail}</AlertDescription>}
        {notice.reconnect ? (
          <AlertAction>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={signInMissing ? retryClerkLoad : () => void reconnect()}
            >
              {disabledTarget ? <T>Turn on</T> : signInMissing ? <T>Reload</T> : <T>Reconnect</T>}
            </Button>
          </AlertAction>
        ) : null}
      </Alert>
      {onUseCode === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={disabled}
          onClick={onUseCode}
        >
          <T>Use a pairing code instead</T>
        </Button>
      )}
    </div>
  );
}

/** Whether a machine is linked already, or how this app knows it when not connected to it. */
export function LinkMachineBadge({ machine }: { readonly machine: LinkableMachine }) {
  const gt = useGT();
  if (machine.linked) {
    return (
      <Badge variant="success" size="sm">
        <T>Linked</T>
      </Badge>
    );
  }
  if (machine.connected) return null;
  return (
    <Badge variant="outline" size="sm">
      {machine.connectOnly ? T3_CONNECT_NAME : gt`Not connected`}
    </Badge>
  );
}

function MachineName({ machine }: { readonly machine: LinkableMachine }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <EnvironmentMachineIcon kind={machine.machine} className="size-4 shrink-0 opacity-80" />
      <span dir="auto" className="min-w-0 truncate">
        {machine.label}
      </span>
    </span>
  );
}

/** The user's other machines, including those on their T3 Connect account, then an address. */
export function LinkMachineSelect({
  machines,
  value,
  onChange,
  disabled,
}: {
  readonly machines: ReadonlyArray<LinkableMachine>;
  readonly value: string | null;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const labelId = useId();
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium text-foreground">
        <T>Machine</T>
      </span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) onChange(next as string);
        }}
      >
        <SelectTrigger aria-labelledby={labelId}>
          <SelectValue>
            {(selected: string | null) => {
              if (selected === ANOTHER_ADDRESS) return gt`Another address…`;
              const machine = machines.find((candidate) => candidate.environmentId === selected);
              return machine === undefined ? (
                gt`Choose a machine`
              ) : (
                <MachineName machine={machine} />
              );
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {machines.map((machine) => (
            <SelectItem key={machine.environmentId} value={machine.environmentId} hideIndicator>
              <span className="flex min-w-0 items-center justify-between gap-3">
                <MachineName machine={machine} />
                <LinkMachineBadge machine={machine} />
              </span>
            </SelectItem>
          ))}
          <SelectItem value={ANOTHER_ADDRESS} hideIndicator>
            <T>Another address…</T>
          </SelectItem>
        </SelectPopup>
      </Select>
    </div>
  );
}
