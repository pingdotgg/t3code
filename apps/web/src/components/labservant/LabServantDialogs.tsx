import { useAtomValue } from "@effect/atom-react";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type LabServantBranch,
  type LabServantClient,
  type LabServantCloneProfile,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantJobSummary,
  type LabServantSettings,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useProjects } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../ui/combobox";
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
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { LabServantConfirmNameDialog } from "./LabServantConfirmNameDialog";
import { afterLabServantJob } from "./labservantNotifications";
import {
  LABSERVANT_PREFIX,
  labservantCopyBytes,
  labservantCreateProblem,
  labservantRequiredBytes,
  normalizeLabServantCity,
  type LabServantCreateProblem,
} from "./labservantPage.logic";
import { labservantAct, labservantRead } from "./labservantState";
import { reportLabServantFailure } from "./labservantUi";

/**
 * Removes an environment's checkout and databases, from the page's pane and the panel alike. Its
 * T3 project is kept or archived once the removal finishes.
 */
export function LabServantRemoveDialog({
  environmentId,
  environment,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  /** Open while set. */
  readonly environment: LabServantEnvironment | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const canArchive = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [archive, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const act = useAtomCommand(labservantAct, { reportFailure: false });
  if (environment === null) return null;
  const project = findProjectByPath(
    projects.filter(
      (candidate) => candidate.environmentId === environmentId && candidate.archivedAt == null,
    ),
    environment.path,
  );
  const close = () => {
    setArchive(false);
    onClose();
  };
  const remove = async (confirm: string) => {
    if (busy) return;
    setBusy(true);
    const result = await act({
      environmentId,
      input: { _tag: "environment.remove", environmentId: environment.id, confirm },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      return reportLabServantFailure(
        gt("Could not remove {name}", { name: environment.name }),
        result,
      );
    }
    if (archive && project !== undefined && result.value._tag === "job") {
      afterLabServantJob(environmentId, result.value.job.id, {
        kind: "archive-project",
        projectId: project.id,
      });
    }
    close();
  };
  const databases = [
    environment.database,
    environment.testDatabase,
    ...environment.otherOwnedDatabases,
  ];
  const changed = environment.git?.changedFiles ?? 0;
  const unpushed = environment.git?.upstream?.ahead ?? 0;
  return (
    <LabServantConfirmNameDialog
      title={
        <T>
          Remove <Var>{environment.name}</Var>?
        </T>
      }
      description={
        <T>
          Permanently deletes this checkout, including uncommitted work, its Herd site and every
          database it owns. The client database it was copied from stays as it is.
        </T>
      }
      details={
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          {changed > 0 || unpushed > 0 ? (
            <p className="font-medium text-destructive-foreground">
              {gt(
                "{changed, plural, one {# uncommitted file} other {# uncommitted files}} · {unpushed, plural, one {# commit not pushed} other {# commits not pushed}}",
                { changed, unpushed },
              )}
            </p>
          ) : null}
          <p className="break-all font-mono">{environment.path}</p>
          <p className="break-all font-mono">{databases.join(", ")}</p>
        </div>
      }
      confirmName={environment.name}
      confirmLabel={gt("Remove environment")}
      ready={!busy}
      onCancel={close}
      onConfirm={(confirm) => void remove(confirm)}
    >
      {project !== undefined && canArchive ? (
        <RadioGroup
          aria-label={gt("Its T3 project")}
          value={archive ? "archive" : "keep"}
          onValueChange={(value) => setArchive(value === "archive")}
        >
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Radio value="keep" />
            <T>
              Keep project <Var>{project.title}</Var>
            </T>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Radio value="archive" />
            <T>Archive project once it's removed</T>
          </label>
        </RadioGroup>
      ) : null}
    </LabServantConfirmNameDialog>
  );
}

const PROBLEM_TEXT: Record<LabServantCreateProblem, string> = {
  "not-configured": msg("Set up the LabServant folders in Settings → Labs first."),
  "source-not-ready": msg("The source checkout isn't ready. Update the source first."),
  "no-client": msg("Choose a client with a local database."),
  disk: msg("There isn't enough free disk space for this copy."),
  "invalid-name": msg("Use lowercase letters, numbers and single hyphens, starting with a letter."),
  taken: msg("That name is already used."),
};

/** A new environment: a city, a client database to copy, and how to start it. */
export function LabServantCreateDialog({
  environmentId,
  snapshot,
  settings,
  open,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
  readonly settings: LabServantSettings;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (job: LabServantJobSummary) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        {open ? (
          <CreateForm
            environmentId={environmentId}
            snapshot={snapshot}
            settings={settings}
            onClose={onClose}
            onCreated={onCreated}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function CreateForm({
  environmentId,
  snapshot,
  settings,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
  readonly settings: LabServantSettings;
  readonly onClose: () => void;
  readonly onCreated: (job: LabServantJobSummary) => void;
}) {
  const gt = useGT();
  const id = useId();
  const read = useAtomCommand(labservantRead, { reportFailure: false });
  const act = useAtomCommand(labservantAct, { reportFailure: false });
  const canAct = useAtomValue(labservantAct.permissionAtom(environmentId));
  const canAddProject = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [city, setCity] = useState("");
  const [clients, setClients] = useState<ReadonlyArray<LabServantClient> | null>(null);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const [clientName, setClientName] = useState<string | null>(null);
  const [profile, setProfile] = useState<LabServantCloneProfile>(settings.cloneProfile);
  const [branch, setBranch] = useState<string | null>(null);
  const [branches, setBranches] = useState<ReadonlyArray<LabServantBranch>>([]);
  const [start, setStart] = useState(settings.startAfterCreate);
  const [addProject, setAddProject] = useState(true);
  const [busy, setBusy] = useState(false);
  const resolve = useMessages();
  const branchSearch = useRef(0);

  const suggest = () =>
    read({ environmentId, input: { _tag: "suggestName" } }).then((result) => {
      if (result._tag === "Success" && result.value._tag === "suggestName") {
        setCity(normalizeLabServantCity(result.value.name));
      }
    });
  const searchBranches = (search: string) => {
    const call = ++branchSearch.current;
    return read({
      environmentId,
      input: { _tag: "branches", ...(search === "" ? {} : { search }) },
    }).then((result) => {
      if (call !== branchSearch.current) return;
      if (result._tag === "Success" && result.value._tag === "branches") {
        setBranches(result.value.branches);
      }
    });
  };
  const load = useEffectEvent(() => {
    void suggest();
    void searchBranches("");
    void read({ environmentId, input: { _tag: "clients" } }).then((result) => {
      if (result._tag !== "Success" || result.value._tag !== "clients") {
        setClients([]);
        return;
      }
      setClients(result.value.clients);
      setFreeBytes(result.value.freeBytes);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the server's clients, a free city and branches once when the dialog opens
  useEffect(() => load(), []);

  const available = (clients ?? []).filter((candidate) => candidate.available);
  const client =
    (clients ?? []).find((candidate) => candidate.name === clientName) ??
    available.find((candidate) => candidate.name === settings.defaultClient) ??
    available[0];
  const copyBytes = labservantCopyBytes(client, profile);
  const problem =
    clients === null
      ? null
      : labservantCreateProblem({ snapshot, city, database: client, profile, freeBytes });
  const submit = async () => {
    if (problem !== null || busy || client === undefined || !canAct) return;
    setBusy(true);
    const result = await act({
      environmentId,
      input: {
        _tag: "environment.create",
        name: LABSERVANT_PREFIX + city,
        client: client.name,
        profile,
        start,
        ...(branch === null ? {} : { branch }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      reportLabServantFailure(gt("Could not create the environment"), result);
      return;
    }
    if (result.value._tag !== "job") return onClose();
    if (addProject && canAddProject) {
      afterLabServantJob(environmentId, result.value.job.id, { kind: "add-project" });
    }
    onCreated(result.value.job);
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>New environment</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            A separate checkout with its own copy of a client database, a test database and a local
            site.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-city`}>
            <T>Name</T>
          </Label>
          <div className="flex items-center gap-2">
            <span className="shrink-0 font-mono text-muted-foreground text-sm">
              {LABSERVANT_PREFIX}
            </span>
            <Input
              id={`${id}-city`}
              value={city}
              onChange={(event) => setCity(normalizeLabServantCity(event.target.value))}
              maxLength={37}
              spellCheck={false}
              autoComplete="off"
              autoFocus
            />
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label={gt("Suggest another city")}
              onClick={() => void suggest()}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-client`}>
            <T>Client database</T>
          </Label>
          <Select
            value={client?.name ?? null}
            onValueChange={(value) => setClientName(value)}
            disabled={clients === null || clients.length === 0}
          >
            <SelectTrigger id={`${id}-client`} size="sm">
              <SelectValue>
                {clients === null
                  ? gt("Loading clients…")
                  : client === undefined
                    ? gt("No client database on this machine")
                    : client.name}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(clients ?? []).map((candidate) => (
                <SelectItem
                  key={candidate.name}
                  value={candidate.name}
                  disabled={!candidate.available}
                >
                  <span className="flex w-full items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {candidate.available ? formatBytes(candidate.bytes) : gt("No local database")}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <p className="text-muted-foreground text-xs">
            {client === undefined
              ? null
              : freeBytes === null
                ? gt("Copies {size}.", { size: formatBytes(copyBytes) })
                : gt("Copies {size}; needs about {required} of the {free} free.", {
                    size: formatBytes(copyBytes),
                    required: formatBytes(labservantRequiredBytes(copyBytes)),
                    free: formatBytes(freeBytes),
                  })}
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-profile`}>
              <T>Database copy</T>
            </Label>
            <Select
              value={profile}
              onValueChange={(value) => {
                if (value === "development" || value === "full") setProfile(value);
              }}
            >
              <SelectTrigger id={`${id}-profile`} size="sm">
                <SelectValue>
                  {profile === "development" ? gt("Development") : gt("Full")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="development">
                  <T>Development</T>
                </SelectItem>
                <SelectItem value="full">
                  <T>Full</T>
                </SelectItem>
              </SelectPopup>
            </Select>
            <p className="text-muted-foreground text-xs">
              {profile === "development"
                ? gt("All application data; Telescope tables stay empty.")
                : gt("Everything, including Telescope history.")}
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-branch`}>
              <T>Branch</T>
            </Label>
            <Combobox
              items={branches}
              itemToStringLabel={(item: LabServantBranch) => item.name}
              itemToStringValue={(item: LabServantBranch) => item.name}
              value={branches.find((item) => item.name === branch) ?? null}
              onValueChange={(item: LabServantBranch | null) => setBranch(item?.name ?? null)}
              onInputValueChange={(value: string) => void searchBranches(value.trim())}
              autoHighlight
            >
              <ComboboxInput id={`${id}-branch`} size="sm" placeholder={gt("master")} showClear />
              <ComboboxPopup>
                <ComboboxEmpty>
                  <T>No branch matches.</T>
                </ComboboxEmpty>
                <ComboboxList scrollAreaClassName="max-h-64">
                  {(item: LabServantBranch) => (
                    <ComboboxItem key={item.name} value={item}>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-mono text-xs">{item.name}</span>
                        <span className="truncate text-muted-foreground text-xs">
                          {item.subject}
                        </span>
                      </span>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
            <p className="text-muted-foreground text-xs">
              <T>Starts on master unless you pick a branch.</T>
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Switch checked={start} onCheckedChange={(checked) => setStart(Boolean(checked))} />
            <T>Start the dev stack when it's ready</T>
          </label>
          {canAddProject ? (
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={addProject}
                onCheckedChange={(checked) => setAddProject(Boolean(checked))}
              />
              <T>Add as project when it's ready</T>
            </label>
          ) : null}
        </div>

        {problem === null ? null : (
          <p className="text-destructive-foreground text-sm" role="alert">
            {resolve(PROBLEM_TEXT[problem])}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={problem !== null || clients === null || busy || !canAct}>
          {busy ? gt("Creating…") : gt("Create environment")}
        </Button>
      </DialogFooter>
    </form>
  );
}
