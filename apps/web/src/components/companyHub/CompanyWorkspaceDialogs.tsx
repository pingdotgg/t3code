import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BuildingIcon, Code2Icon, FolderPlusIcon, Link2Icon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useCompanyActions } from "~/hooks/useCompanyActions";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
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
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const NONE_VALUE = "__none__";

export function CreateCompanyDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly candidateCodebases: ReadonlyArray<SidebarProjectSnapshot>;
}) {
  const gt = useGT();
  const nameId = useId();
  const codebaseId = useId();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { createCompany } = useCompanyActions();

  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const defaultEnvironmentId =
    connectedEnvironments.find((env) => env.environmentId === primaryEnvironmentId)
      ?.environmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;

  const [name, setName] = useState("");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedCodebaseValue, setSelectedCodebaseValue] = useState<string>(NONE_VALUE);
  const [busy, setBusy] = useState(false);

  const environmentId = selectedEnvironmentId ?? defaultEnvironmentId;
  const codebasesOnEnvironment = props.candidateCodebases.filter((group) =>
    group.memberProjects.some((member) => member.environmentId === environmentId),
  );
  const resolvedCodebaseValue = codebasesOnEnvironment.some(
    (group) => group.projectKey === selectedCodebaseValue,
  )
    ? selectedCodebaseValue
    : NONE_VALUE;

  const reset = () => {
    setName("");
    setSelectedCodebaseValue(NONE_VALUE);
    setBusy(false);
  };

  const handleSubmit = async () => {
    if (!environmentId || name.trim().length === 0 || busy) return;
    setBusy(true);
    const chosenCodebase = codebasesOnEnvironment.find(
      (group) => group.projectKey === resolvedCodebaseValue,
    );
    const codebaseMember = chosenCodebase?.memberProjects.find(
      (member) => member.environmentId === environmentId,
    );
    const createdKey = await createCompany({
      environmentId,
      name: name.trim(),
      codebaseProjectId: codebaseMember?.id ?? null,
    });
    setBusy(false);
    if (createdKey !== null) {
      reset();
      props.onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) reset();
        props.onOpenChange(nextOpen);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <BuildingIcon className="size-4 text-muted-foreground" aria-hidden />
              <T>New company</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Create a workspace for your company's brain, projects, codebase, and team. Everything
              inside shares the same context.
            </T>
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={nameId}>
                  <T>Company name</T>
                </Label>
                <Input
                  id={nameId}
                  autoFocus
                  placeholder={gt`e.g. Struvia`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={busy}
                />
              </div>

              {connectedEnvironments.length > 1 && environmentId !== null ? (
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Machine</T>
                  </Label>
                  <Select
                    value={environmentId}
                    onValueChange={(value) => {
                      if (value !== null) setSelectedEnvironmentId(value as EnvironmentId);
                    }}
                    disabled={busy}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue>
                        {(val: string) =>
                          connectedEnvironments.find((env) => env.environmentId === val)?.label ??
                          val
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {connectedEnvironments.map((env) => (
                        <SelectItem key={env.environmentId} value={env.environmentId}>
                          {env.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={codebaseId}>
                  <T>Primary codebase (optional)</T>
                </Label>
                <Select
                  value={resolvedCodebaseValue}
                  onValueChange={(value) => {
                    if (value !== null) setSelectedCodebaseValue(value);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger id={codebaseId} size="sm">
                    <SelectValue>
                      {(val: string) =>
                        val === NONE_VALUE
                          ? gt`None yet (link later)`
                          : (codebasesOnEnvironment.find((g) => g.projectKey === val)
                              ?.displayName ?? gt`None yet (link later)`)
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NONE_VALUE}>
                      <T>None yet (link later)</T>
                    </SelectItem>
                    {codebasesOnEnvironment.map((group) => (
                      <SelectItem key={group.projectKey} value={group.projectKey}>
                        {group.displayName}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Coding tasks from this company open straight in the linked codebase while
                    sharing the company brain.
                  </T>
                </p>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => props.onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || environmentId === null || name.trim().length === 0}
            >
              <T>Create company</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function AddCompanyProjectDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly company: SidebarProjectSnapshot;
  readonly attachableProjects: ReadonlyArray<SidebarProjectSnapshot>;
  readonly initialMode?: "create" | "attach" | "codebase";
}) {
  const gt = useGT();
  const nameId = useId();
  const existingId = useId();
  const { createProjectInCompany, attachProjectToCompany, linkCodebase } = useCompanyActions();

  const companyMember = props.company.memberProjects[0] ?? props.company;
  const attachableOnEnv = props.attachableProjects.filter(
    (group) =>
      group.projectKey !== props.company.projectKey &&
      group.memberProjects.some((member) => member.environmentId === companyMember.environmentId),
  );

  const [modeOverride, setModeOverride] = useState<"create" | "attach" | null>(null);
  const [name, setName] = useState("");
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(
    attachableOnEnv[0]?.projectKey ?? NONE_VALUE,
  );
  const [busy, setBusy] = useState(false);

  const requestedMode =
    props.initialMode === "codebase" ? "codebase" : (modeOverride ?? props.initialMode ?? "create");
  const effectiveMode =
    requestedMode === "attach" && attachableOnEnv.length === 0 ? "create" : requestedMode;

  const resolvedSelectedKey = attachableOnEnv.some((g) => g.projectKey === selectedProjectKey)
    ? selectedProjectKey
    : (attachableOnEnv[0]?.projectKey ?? NONE_VALUE);

  const reset = () => {
    setModeOverride(null);
    setName("");
    setSelectedProjectKey(attachableOnEnv[0]?.projectKey ?? NONE_VALUE);
    setBusy(false);
  };

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    let ok = false;
    if (effectiveMode === "create") {
      if (name.trim().length > 0) {
        const created = await createProjectInCompany({
          environmentId: companyMember.environmentId,
          companyProjectId: companyMember.id,
          name: name.trim(),
        });
        ok = created !== null;
      }
    } else {
      const target = attachableOnEnv.find((g) => g.projectKey === resolvedSelectedKey);
      if (target) {
        ok =
          effectiveMode === "codebase"
            ? await linkCodebase(props.company, target)
            : await attachProjectToCompany(props.company, target);
      }
    }
    setBusy(false);
    if (ok) {
      reset();
      props.onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) reset();
        props.onOpenChange(nextOpen);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              {effectiveMode === "codebase" ? (
                <Code2Icon className="size-4 text-muted-foreground" aria-hidden />
              ) : effectiveMode === "attach" ? (
                <Link2Icon className="size-4 text-muted-foreground" aria-hidden />
              ) : (
                <FolderPlusIcon className="size-4 text-muted-foreground" aria-hidden />
              )}
              {effectiveMode === "codebase" ? (
                <T>
                  Link codebase to <Var>{props.company.displayName}</Var>
                </T>
              ) : (
                <T>
                  Add project to <Var>{props.company.displayName}</Var>
                </T>
              )}
            </span>
          </DialogTitle>
          <DialogDescription>
            {effectiveMode === "codebase" ? (
              <T>Choose the repository that coding tasks in this company work in by default.</T>
            ) : (
              <T>
                Create a new initiative or link an existing folder or repository into this company.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <DialogPanel>
            <div className="flex flex-col gap-4">
              {props.initialMode !== "codebase" && attachableOnEnv.length > 0 ? (
                <div className="flex gap-1 rounded-lg bg-muted/60 p-1">
                  <button
                    type="button"
                    onClick={() => setModeOverride("create")}
                    className={
                      effectiveMode === "create"
                        ? "flex-1 cursor-pointer rounded-md bg-background px-2.5 py-1.5 text-xs font-medium text-foreground shadow-xs"
                        : "flex-1 cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                    }
                  >
                    <T>New project</T>
                  </button>
                  <button
                    type="button"
                    onClick={() => setModeOverride("attach")}
                    className={
                      effectiveMode === "attach"
                        ? "flex-1 cursor-pointer rounded-md bg-background px-2.5 py-1.5 text-xs font-medium text-foreground shadow-xs"
                        : "flex-1 cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                    }
                  >
                    <T>Link existing</T>
                  </button>
                </div>
              ) : null}

              {effectiveMode === "create" ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={nameId}>
                    <T>Project name</T>
                  </Label>
                  <Input
                    id={nameId}
                    autoFocus
                    placeholder={gt`e.g. Q3 Launch, Outbound, Marketing`}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={busy}
                  />
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Works for any initiative: marketing, operations, hiring, or a new codebase.
                    </T>
                  </p>
                </div>
              ) : attachableOnEnv.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>
                    No available repositories on this machine yet. Add or clone a project first,
                    then link it as this company's codebase.
                  </T>
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={existingId}>
                    {effectiveMode === "codebase" ? (
                      <T>Existing codebase</T>
                    ) : (
                      <T>Existing project</T>
                    )}
                  </Label>
                  <Select
                    value={resolvedSelectedKey}
                    onValueChange={(value) => {
                      if (value !== null) setSelectedProjectKey(value);
                    }}
                    disabled={busy}
                  >
                    <SelectTrigger id={existingId} size="sm">
                      <SelectValue>
                        {(val: string) =>
                          attachableOnEnv.find((g) => g.projectKey === val)?.displayName ??
                          gt`Choose a project`
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {attachableOnEnv.map((group) => (
                        <SelectItem key={group.projectKey} value={group.projectKey}>
                          {group.displayName}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => props.onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                busy ||
                (effectiveMode === "create"
                  ? name.trim().length === 0
                  : resolvedSelectedKey === NONE_VALUE)
              }
            >
              {effectiveMode === "codebase" ? (
                <T>Link codebase</T>
              ) : effectiveMode === "attach" ? (
                <T>Link project</T>
              ) : (
                <T>Create project</T>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
