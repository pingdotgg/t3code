import type {
  EnvironmentId,
  LabServantAction,
  LabServantBranch,
  LabServantClient,
  LabServantCloneProfile,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useState } from "react";

import { formatBytes } from "../../../lib/formatBytes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import {
  labservantArtisanIsDestructive,
  labservantClientName,
  labservantConfirmName,
  type LabServantTargetView,
} from "./labservantEnvironment.logic";
import { useLabServantRead } from "./useLabServantCommands";

export type LabServantDialog =
  | { readonly kind: "remove" }
  | { readonly kind: "resetTests" }
  | { readonly kind: "changeClient" }
  | { readonly kind: "artisan" }
  | { readonly kind: "git"; readonly op: "switch" | "checkout" };

const onEnter = (submit: () => void) => (event: React.KeyboardEvent<HTMLInputElement>) => {
  if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
  event.preventDefault();
  submit();
};

/** The open dialog for one target; each submits one action and closes. */
export function LabServantDialogs(props: {
  readonly environmentId: EnvironmentId;
  readonly view: LabServantTargetView;
  readonly dialog: LabServantDialog | null;
  readonly onClose: () => void;
  readonly act: (action: LabServantAction) => Promise<unknown>;
}) {
  const { dialog, view, onClose, act } = props;
  const env = view.environment;
  const confirmName = labservantConfirmName(view);
  const submit = (action: LabServantAction) => {
    onClose();
    void act(action);
  };
  if (dialog === null) return null;
  switch (dialog.kind) {
    case "remove":
      if (env === null) return null;
      return (
        <ConfirmByNameDialog
          title={
            <T>
              Remove <Var>{env.name}</Var>?
            </T>
          }
          description={
            <T>
              Permanently deletes this checkout, including uncommitted work, its Herd site and every
              database it owns. The T3 project stays.
            </T>
          }
          details={<RemoveDetails view={view} />}
          confirmName={confirmName}
          confirmLabel={<T>Remove environment</T>}
          onCancel={onClose}
          onConfirm={(confirm) =>
            submit({ _tag: "environment.remove", environmentId: env.id, confirm })
          }
        />
      );
    case "resetTests":
      if (env === null) return null;
      return (
        <ConfirmByNameDialog
          title={<T>Reset the test database?</T>}
          description={
            <T>
              Replaces the dedicated test database with fresh repository fixtures and runs
              migrations. The application database is untouched.
            </T>
          }
          confirmName={confirmName}
          confirmLabel={<T>Reset test database</T>}
          onCancel={onClose}
          onConfirm={(confirm) =>
            submit({ _tag: "environment.resetTests", environmentId: env.id, confirm })
          }
        />
      );
    case "changeClient":
      if (env === null) return null;
      return (
        <ChangeClientDialog
          environmentId={props.environmentId}
          currentClient={labservantClientName(env)}
          confirmName={confirmName}
          onCancel={onClose}
          onConfirm={(client, profile, confirm) =>
            submit({
              _tag: "environment.switchClient",
              environmentId: env.id,
              client,
              profile,
              confirm,
            })
          }
        />
      );
    case "artisan":
      return (
        <RunArtisanDialog
          confirmName={confirmName}
          onCancel={onClose}
          onRun={(args, confirm) =>
            submit({
              _tag: "artisan",
              target: view.target,
              args,
              ...(confirm === undefined ? {} : { confirm }),
            })
          }
        />
      );
    case "git":
      if (env === null) return null;
      return (
        <GitRefDialog
          environmentId={props.environmentId}
          op={dialog.op}
          currentBranch={view.git?.branch ?? null}
          onCancel={onClose}
          onSubmit={(input) => submit({ _tag: "git", environmentId: env.id, ...input })}
        />
      );
  }
}

function RemoveDetails({ view }: { view: LabServantTargetView }) {
  const gt = useGT();
  const env = view.environment;
  if (env === null) return null;
  const changed = view.git?.changedFiles ?? 0;
  const unpushed = view.git?.upstream?.ahead ?? 0;
  const databases = [env.database, env.testDatabase, ...env.otherOwnedDatabases];
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {changed > 0 || unpushed > 0 ? (
        <p className="font-medium text-destructive-foreground">
          {gt(
            "{changed, plural, one {# uncommitted file} other {# uncommitted files}} · {unpushed, plural, one {# commit not pushed} other {# commits not pushed}}",
            { changed, unpushed },
          )}
        </p>
      ) : null}
      <p className="break-all font-mono">{env.path}</p>
      <p className="break-all font-mono">{databases.join(", ")}</p>
    </div>
  );
}

/** T3's AlertDialog with the exact environment name typed before the destructive button enables. */
function ConfirmByNameDialog(props: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly details?: ReactNode;
  readonly confirmName: string;
  readonly confirmLabel: ReactNode;
  readonly children?: ReactNode;
  readonly ready?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (confirm: string) => void;
}) {
  const gt = useGT();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const matches = typed === props.confirmName && props.ready !== false;
  const confirm = () => {
    if (matches) props.onConfirm(typed);
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 px-6 pb-4">
          {props.details}
          {props.children}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>
              <T>
                Type <Var>{<span className="font-mono">{props.confirmName}</span>}</Var> to confirm
              </T>
            </Label>
            <Input
              id={inputId}
              font="mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              aria-label={gt("Environment name")}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={onEnter(confirm)}
            />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={!matches} onClick={confirm}>
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function ChangeClientDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly currentClient: string;
  readonly confirmName: string;
  readonly onCancel: () => void;
  readonly onConfirm: (client: string, profile: LabServantCloneProfile, confirm: string) => void;
}) {
  const gt = useGT();
  const { read } = useLabServantRead(props.environmentId);
  const [clients, setClients] = useState<ReadonlyArray<LabServantClient> | null>(null);
  const [client, setClient] = useState("");
  const [profile, setProfile] = useState<LabServantCloneProfile>("development");
  const fetchClients = useEffectEvent(() => read({ _tag: "clients" }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's client list once the dialog opens
  useEffect(() => {
    let active = true;
    void fetchClients().then((result) => {
      if (active) setClients(result?.clients ?? []);
    });
    return () => {
      active = false;
    };
  }, []);
  // Until the user picks one, the first other client with a local database.
  const chosen =
    client || (clients?.find((c) => c.available && c.name !== props.currentClient)?.name ?? "");
  const selected = clients?.find((c) => c.name === chosen && c.name !== props.currentClient);
  return (
    <ConfirmByNameDialog
      title={<T>Change client</T>}
      description={
        <T>
          Replaces the <Var>{props.currentClient}</Var> application data with a fresh copy of
          another client. The checkout, branch, test database and database name stay.
        </T>
      }
      confirmName={props.confirmName}
      confirmLabel={<T>Change client</T>}
      ready={selected !== undefined}
      onCancel={props.onCancel}
      onConfirm={(confirm) => props.onConfirm(chosen, profile, confirm)}
    >
      <div className="flex flex-wrap gap-2">
        <Select value={chosen} onValueChange={(value) => setClient(String(value ?? ""))}>
          <SelectTrigger size="compact" className="min-w-48 flex-1" aria-label={gt("Client")}>
            <SelectValue>
              {chosen || (clients === null ? gt("Loading…") : gt("Choose a client"))}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {(clients ?? []).map((c) => (
              <SelectItem
                key={c.name}
                value={c.name}
                disabled={!c.available || c.name === props.currentClient}
              >
                <span className="flex items-baseline gap-2">
                  <span>{c.name}</span>
                  <span className="text-muted-foreground text-xs">
                    {c.name === props.currentClient
                      ? gt("current")
                      : c.available
                        ? formatBytes(c.bytes)
                        : gt("no local database")}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={profile}
          onValueChange={(value) => setProfile(value === "full" ? "full" : "development")}
        >
          <SelectTrigger size="compact" className="w-36" aria-label={gt("Database copy")}>
            <SelectValue>
              {profile === "full" ? gt("Full copy") : gt("Development copy")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="development">
              <T>Development copy</T>
            </SelectItem>
            <SelectItem value="full">
              <T>Full copy</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      </div>
    </ConfirmByNameDialog>
  );
}

function RunArtisanDialog(props: {
  readonly confirmName: string;
  readonly onCancel: () => void;
  readonly onRun: (args: string, confirm: string | undefined) => void;
}) {
  const gt = useGT();
  const confirmId = useId();
  const [args, setArgs] = useState("");
  const [typed, setTyped] = useState("");
  const destructive = labservantArtisanIsDestructive(args);
  const canRun = args.trim() !== "" && (!destructive || typed === props.confirmName);
  const run = () => {
    if (canRun) props.onRun(args.trim(), destructive ? typed : undefined);
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onCancel())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Run artisan</T>
          </DialogTitle>
          <DialogDescription>
            <T>Runs php artisan in the checkout as a job. Arguments are split without a shell.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Input
              font="mono"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder="route:list --path=api"
              aria-label={gt("Artisan command")}
              value={args}
              onChange={(event) => setArgs(event.target.value)}
              onKeyDown={onEnter(run)}
            />
            {destructive ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-destructive-foreground text-xs">
                  <T>This command discards data.</T>
                </p>
                <Label htmlFor={confirmId}>
                  <T>
                    Type <Var>{<span className="font-mono">{props.confirmName}</span>}</Var> to
                    confirm
                  </T>
                </Label>
                <Input
                  id={confirmId}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  onKeyDown={onEnter(run)}
                />
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={props.onCancel}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={!canRun}
            onClick={run}
          >
            <T context="verb, button">Run</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const SHA = /^[0-9a-f]{7,40}$/i;

function GitRefDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly op: "switch" | "checkout";
  readonly currentBranch: string | null;
  readonly onCancel: () => void;
  readonly onSubmit: (
    input: Pick<
      Extract<LabServantAction, { readonly _tag: "git" }>,
      "op" | "branch" | "ref" | "create" | "migrate"
    >,
  ) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const { read } = useLabServantRead(props.environmentId);
  const [value, setValue] = useState("");
  const [migrate, setMigrate] = useState(true);
  const [branches, setBranches] = useState<ReadonlyArray<LabServantBranch>>([]);
  const search = value.trim();
  const fetchBranches = useEffectEvent((term: string) =>
    read({ _tag: "branches", ...(term === "" ? {} : { search: term }) }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- searches the server's branch list as the user types
  useEffect(() => {
    let active = true;
    void fetchBranches(search).then((result) => {
      if (active && result !== null) setBranches(result.branches);
    });
    return () => {
      active = false;
    };
  }, [search]);
  const exists = branches.some((branch) => branch.name === search);
  const create = props.op === "switch" && !exists && !SHA.test(search);
  const canSubmit = search !== "" && search !== props.currentBranch;
  const submit = () => {
    if (!canSubmit) return;
    props.onSubmit(
      props.op === "switch"
        ? { op: "switch", branch: search, migrate, ...(create ? { create: true } : {}) }
        : { op: "checkout", ref: search, migrate },
    );
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onCancel())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{props.op === "switch" ? gt("Switch branch") : gt("Check out")}</DialogTitle>
          <DialogDescription>
            {props.op === "switch"
              ? gt(
                  "Switches this checkout to the branch itself. A name that doesn't exist yet becomes a new branch from origin/master.",
                )
              : gt(
                  "Puts a branch's latest commit, or a commit SHA, here for a browser check without switching branches.",
                )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Input
              font="mono"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              list={listId}
              placeholder={props.op === "switch" ? gt("Branch name") : gt("Branch or commit SHA")}
              aria-label={props.op === "switch" ? gt("Branch name") : gt("Branch or commit SHA")}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={onEnter(submit)}
            />
            <datalist id={listId}>
              {branches.map((branch) => (
                <option key={branch.name} value={branch.name}>
                  {branch.subject}
                </option>
              ))}
            </datalist>
            {create && search !== "" ? (
              <p className="text-muted-foreground text-xs">
                <T>
                  Creates <Var>{<span className="font-mono">{search}</span>}</Var> from
                  origin/master.
                </T>
              </p>
            ) : null}
            <Label>
              <Switch size="sm" checked={migrate} onCheckedChange={(next) => setMigrate(next)} />
              <T>Run new migrations afterwards</T>
            </Label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={props.onCancel}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={!canSubmit} onClick={submit}>
            {props.op === "checkout"
              ? gt("Check out")
              : create
                ? gt("Create branch")
                : gt("Switch")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
