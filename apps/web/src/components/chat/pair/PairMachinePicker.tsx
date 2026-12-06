import { useAtomValue } from "@effect/atom-react";
import type {
  DispatchPairSnapshot,
  EnvironmentId,
  ThreadHandoffOption,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { Fragment, useId, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { refereeStatusAtomFamily } from "~/rpc/referee";
import { useEnvironmentMachines, useEnvironments } from "~/state/environments";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import {
  bootServiceSettingsLink,
  useBootServiceView,
} from "../../settings/bootService/bootServiceState";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { useRefereeModeLabel } from "../refereeCopy";
import type { PickerMachineInput, PickerRow } from "./machinePicker.logic";
import { dispatchPairAtoms } from "./pairState";

type MachineBase = Omit<PickerMachineInput, "boot" | "referee" | "pairs" | "canRunPairs">;

type HandoffOptionsAtom = Atom.Atom<
  AsyncResult.AsyncResult<{ readonly options: ReadonlyArray<ThreadHandoffOption> }, unknown>
>;

const NO_HANDOFF_OPTIONS: HandoffOptionsAtom = Atom.make(
  AsyncResult.initial<{ readonly options: ReadonlyArray<ThreadHandoffOption> }, unknown>(),
).pipe(Atom.withLabel("dispatch-pair:no-handoff-options"));

function pairsState(
  result: AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>,
): PickerMachineInput["pairs"] {
  if (AsyncResult.isSuccess(result)) return result.value.status;
  return AsyncResult.isFailure(result) ? "unsupported" : "loading";
}

/**
 * Hands `children` what every machine RuCode knows reports for starting a pair. Each machine's
 * own subscriptions live in their own component, so the list can grow without hooks in a loop.
 */
export function PickerMachineInputs({
  environmentId,
  plannerThreadId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly plannerThreadId: ThreadId;
  readonly children: (inputs: ReadonlyArray<PickerMachineInput>) => ReactNode;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machines = useEnvironmentMachines();
  const canMove = useAtomValue(canMoveThreadsAtom(environmentId));
  const hasOthers = environments.some((environment) => environment.environmentId !== environmentId);
  const handoffOptions: HandoffOptionsAtom =
    canMove && hasOthers
      ? threadHandoffEnvironment.options({ environmentId, input: { threadId: plannerThreadId } })
      : NO_HANDOFF_OPTIONS;
  const handoff = useAtomValue(handoffOptions);
  const here =
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? "";
  const notLinked = gt("Not linked to {machine}", { machine: here });
  const optionsFailure = AsyncResult.isFailure(handoff) ? Cause.squash(handoff.cause) : null;
  const noMachineReachable = !canMove
    ? notLinked
    : optionsFailure === null
      ? null
      : optionsFailure instanceof Error
        ? optionsFailure.message
        : notLinked;

  const bases = environments.map((environment): MachineBase => {
    const isCurrent = environment.environmentId === environmentId;
    const profile = Option.getOrNull(environment.entry.profile);
    const ssh = profile?._tag === "SshConnectionProfile" ? profile.target : null;
    const option = AsyncResult.isSuccess(handoff)
      ? handoff.value.options.find(
          (candidate) => candidate.environmentId === environment.environmentId,
        )
      : undefined;
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      kind: machines.get(environment.environmentId) ?? "server",
      os: environment.serverConfig?.environment.platform.os ?? "unknown",
      isCurrent,
      connected: environment.connection.phase === "connected",
      account: ssh?.username ?? null,
      sshHost: ssh?.hostname ?? null,
      moveReason: isCurrent
        ? null
        : (noMachineReachable ??
          (!AsyncResult.isSuccess(handoff)
            ? null
            : option === undefined
              ? notLinked
              : option.reason)),
      projectSelectionRequired: option?.projectSelectionRequired === true,
    };
  });

  return (
    <CollectMachineInputs bases={bases} collected={[]}>
      {children}
    </CollectMachineInputs>
  );
}

function CollectMachineInputs({
  bases,
  collected,
  children,
}: {
  readonly bases: ReadonlyArray<MachineBase>;
  readonly collected: ReadonlyArray<PickerMachineInput>;
  readonly children: (inputs: ReadonlyArray<PickerMachineInput>) => ReactNode;
}) {
  const next = bases[collected.length];
  if (next === undefined) return children(collected);
  return (
    <MachineInput key={next.environmentId} base={next} bases={bases} collected={collected}>
      {children}
    </MachineInput>
  );
}

function MachineInput({
  base,
  bases,
  collected,
  children,
}: {
  readonly base: MachineBase;
  readonly bases: ReadonlyArray<MachineBase>;
  readonly collected: ReadonlyArray<PickerMachineInput>;
  readonly children: (inputs: ReadonlyArray<PickerMachineInput>) => ReactNode;
}) {
  const boot = useBootServiceView(base.environmentId);
  const referee = useAtomValue(
    refereeStatusAtomFamily({ environmentId: base.environmentId, input: {} }),
  );
  const pairs = useAtomValue(
    dispatchPairAtoms.snapshot({ environmentId: base.environmentId, input: {} }),
  );
  const canUnpack =
    useAtomValue(dispatchPairAtoms.unpackInitiative.permissionAtom(base.environmentId)) === true;
  const canStart =
    useAtomValue(dispatchPairAtoms.start.permissionAtom(base.environmentId)) === true;
  const canAuthorize =
    useAtomValue(dispatchPairAtoms.authorize.permissionAtom(base.environmentId)) === true;
  const input: PickerMachineInput = {
    ...base,
    canRunPairs: canUnpack && canStart && canAuthorize,
    boot,
    referee: AsyncResult.isSuccess(referee) ? referee.value : null,
    pairs: pairsState(pairs),
  };
  return (
    <CollectMachineInputs bases={bases} collected={[...collected, input]}>
      {children}
    </CollectMachineInputs>
  );
}

export function PairMachinePicker({
  rows,
  value,
  onValueChange,
}: {
  readonly rows: ReadonlyArray<PickerRow>;
  readonly value: EnvironmentId | null;
  readonly onValueChange: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <RadioGroup
      aria-label={gt("Machine to run the pair on")}
      value={value ?? ""}
      onValueChange={(next) => onValueChange(next as EnvironmentId)}
    >
      {rows.map((row) => (
        <MachineRow key={row.input.environmentId} row={row} />
      ))}
    </RadioGroup>
  );
}

/**
 * The name is the radio's label and stretches over the whole row, so a click anywhere selects the
 * machine. The facts stay outside the label so the settings link in them is a link, not part of a
 * label whose click selects.
 */
function MachineRow({ row }: { readonly row: PickerRow }) {
  const radioId = useId();
  return (
    <div
      data-machine-row=""
      className="relative flex items-start gap-2.5 px-2 text-sm has-data-disabled:text-muted-foreground"
    >
      <Radio
        id={radioId}
        aria-describedby={`${radioId}-facts`}
        className="mt-0.5"
        value={row.input.environmentId}
        disabled={row.disabled !== null}
      />
      <MachineSummary row={row} radioId={radioId} />
    </div>
  );
}

/** The machine's name over one line of what it means for a long run, or why it can't take one. */
export function MachineSummary({
  row,
  radioId,
}: {
  readonly row: PickerRow;
  /** The radio this summary names, when it is a picker row. */
  readonly radioId?: string;
}) {
  const name = (
    <>
      <EnvironmentMachineIcon kind={row.input.kind} className="size-3.5 shrink-0" />
      <span className="truncate">{row.input.label}</span>
    </>
  );
  const nameClassName = "flex min-w-0 items-center gap-1.5 font-medium";
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {radioId === undefined ? (
        <span className={nameClassName}>{name}</span>
      ) : (
        <label htmlFor={radioId} className={cn(nameClassName, "after:absolute after:inset-0")}>
          {name}
        </label>
      )}
      <MachineFacts row={row} id={radioId === undefined ? undefined : `${radioId}-facts`} />
    </span>
  );
}

function MachineFacts({ row, id }: { readonly row: PickerRow; readonly id?: string | undefined }) {
  const gt = useGT();
  const modeLabel = useRefereeModeLabel();
  const { input } = row;
  if (row.disabled !== null) {
    const reason = (() => {
      switch (row.disabled.kind) {
        case "not-connected":
          return gt("Not connected");
        case "dispatch-missing":
          return gt("Dispatch isn't installed");
        case "dispatch-incompatible":
          return gt("Needs a newer dispatch");
        case "server-too-old":
          return gt("Update RuCode on {machine}", { machine: input.label });
        case "operator-unbound":
          return gt("Dispatch on {machine} isn't accepting RuCode", { machine: input.label });
        case "unreadable":
          return gt("Can't read dispatch on {machine}", { machine: input.label });
        case "no-permission":
          return gt("This connection can't start pairs on {machine}", { machine: input.label });
        case "pick-project-there":
          return gt("Open this project on {machine} first", { machine: input.label });
        case "move-unavailable":
          return row.disabled.reason;
        case "pack-failed":
          return row.disabled.message;
      }
    })();
    return (
      <span id={id} className="text-muted-foreground text-xs">
        {reason}
      </span>
    );
  }

  const bootFact = (() => {
    switch (row.bootFact) {
      case "starts-at-boot":
        return gt("Starts at boot");
      case "starts-at-login":
        return gt("Starts at login");
      case "stops-when-mac-sleeps":
        return gt("Stops when this Mac sleeps");
      case "no-boot-start":
        return (
          <Link {...bootServiceSettingsLink(input.environmentId)} className="relative underline">
            {gt("Doesn't start at boot")}
          </Link>
        );
      case "no-login-start":
        return (
          <Link {...bootServiceSettingsLink(input.environmentId)} className="relative underline">
            {gt("Doesn't start at login")}
          </Link>
        );
      case null:
        return null;
    }
  })();
  const facts: ReadonlyArray<readonly [string, ReactNode]> = [
    ...(input.isCurrent ? [["current", gt("This chat's machine")] as const] : []),
    ...(input.account === null
      ? []
      : [["account", gt("Account {account}", { account: input.account })] as const]),
    ...(bootFact === null ? [] : [["boot", bootFact] as const]),
    ...(input.referee?.status === "present"
      ? [["referee", gt("Referee: {mode}", { mode: modeLabel(input.referee.mode) })] as const]
      : []),
  ];
  if (facts.length === 0) return null;
  return (
    <span id={id} className="text-muted-foreground text-xs">
      {facts.map(([key, fact], index) => (
        <Fragment key={key}>
          {index === 0 ? null : " · "}
          {fact}
        </Fragment>
      ))}
    </span>
  );
}
