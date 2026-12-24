import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type CompanyBrainCollection,
  CompanyBrainCollectionId,
  type CompanyBrainRecordSummary,
} from "@t3tools/contracts/companyBrain";
import { useAtomValue } from "@effect/atom-react";
import { EMPLOYEE_PROVIDER_LABELS, TEAM_COLLECTION } from "@t3tools/shared/companyTeam";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, Var } from "gt-react";
import { ArrowRightIcon, PlusIcon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/t4/messages";

import { companyBrainEnvironment } from "~/state/companyBrain";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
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
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { brainFailure } from "./companyBrain.logic";
import { COMPANY_DIR } from "./companyHub.logic";
import {
  EMPLOYEE_TEMPLATES,
  type Employee,
  type EmployeeTemplate,
  employeeBody,
  employeeCollections,
  employeeFields,
  employeeFromRecord,
  TEAM_COLLECTION_LABEL,
} from "./companyTeam.logic";
import { useStartBotThread } from "./useStartBotThread";

const TEAM_DESCRIPTION =
  "The AI employees that work on this company. One file per employee, with the role, where it runs, and its instructions.";

/** Hiring writes a brain record, so the roster works without a new store or a new schema. */
export function CompanyTeamSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const listing = useAtomValue(
    companyBrainEnvironment.collections({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const canWrite = useAtomValue(
    companyBrainEnvironment.saveRecord.permissionAtom(props.environmentId),
  );
  const saveCollection = useAtomCommand(companyBrainEnvironment.saveCollection, {
    label: "add team collection",
  });
  const saveRecord = useAtomCommand(companyBrainEnvironment.saveRecord, {
    label: "hire employee",
  });
  const [hiring, setHiring] = useState(false);

  const collections = AsyncResult.getOrElse(listing, () => null)?.collections ?? [];
  const team = collections.find((collection) => collection.id === TEAM_COLLECTION) ?? null;

  const hire = async (template: EmployeeTemplate) => {
    if (hiring || !canWrite) return;
    setHiring(true);
    if (team === null) {
      const created = await saveCollection({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          collection: CompanyBrainCollectionId.make(TEAM_COLLECTION),
          label: TEAM_COLLECTION_LABEL,
          description: TEAM_DESCRIPTION,
        },
      });
      if (created._tag === "Failure") {
        setHiring(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not start the team")),
            description: brainFailure(created.cause).message,
          }),
        );
        return;
      }
    }
    const saved = await saveRecord({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        collection: CompanyBrainCollectionId.make(TEAM_COLLECTION),
        title: template.role,
        set: employeeFields(template),
        body: employeeBody(template),
      },
    });
    setHiring(false);
    if (saved._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not hire")),
          description: brainFailure(saved.cause).message,
        }),
      );
    }
  };

  return (
    <section aria-labelledby="company-hub-team" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="company-hub-team" className="text-sm font-medium text-muted-foreground">
          <T>Team</T>
        </h2>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                className="ml-auto"
                disabled={!canWrite || hiring}
              />
            }
          >
            <PlusIcon aria-hidden />
            <T context="verb">Hire</T>
          </MenuTrigger>
          <MenuPopup align="end">
            {EMPLOYEE_TEMPLATES.map((template) => (
              <MenuItem key={template.id} onClick={() => void hire(template)}>
                <span className="flex min-w-0 items-baseline gap-2">
                  <span>{template.role}</span>
                  <span className="text-xs text-muted-foreground">
                    {EMPLOYEE_PROVIDER_LABELS[template.provider]}
                  </span>
                </span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      {listing._tag === "Failure" ? (
        <p role="alert" className="text-sm text-destructive">
          {brainFailure(listing.cause).message}
        </p>
      ) : listing._tag === "Initial" ? null : team === null ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No team yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Hire an AI employee for a job you keep doing.</T>{" "}
              <T>
                Each one is a record in{" "}
                <Var>
                  {COMPANY_DIR}/{TEAM_COLLECTION}/
                </Var>{" "}
                with its role and instructions, so it can work from the same brain as everyone else.
              </T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <TeamRoster
          environmentId={props.environmentId}
          projectId={props.projectId}
          collection={team}
        />
      )}
    </section>
  );
}

function TeamRoster(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly collection: CompanyBrainCollection;
}) {
  const listing = useAtomValue(
    companyBrainEnvironment.records({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, collection: props.collection.id },
    }),
  );
  const [asking, setAsking] = useState<Employee | null>(null);
  const records = AsyncResult.getOrElse(listing, () => null)?.records ?? [];

  return (
    <>
      {records.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>
            Hire someone with <span className="font-medium">Hire</span>.
          </T>{" "}
          <T>
            Their instructions live in their record, so you can change how they work in Company
            brain.
          </T>
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {records.map((record) => (
            <EmployeeCard
              key={record.id}
              record={record}
              onAsk={() => setAsking(employeeFromRecord(record))}
            />
          ))}
        </div>
      )}
      {asking !== null ? (
        <AskEmployeeDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          employee={asking}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </>
  );
}

function EmployeeCard(props: {
  readonly record: CompanyBrainRecordSummary;
  readonly onAsk: () => void;
}) {
  const employee = employeeFromRecord(props.record);
  const collections = employeeCollections(props.record);
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 bg-background/70 px-3 py-2.5">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{employee.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{employee.providerLabel}</span>
      </div>
      <span className="text-xs text-muted-foreground">{employee.role}</span>
      {collections.length > 0 ? (
        <span className="truncate text-xs text-muted-foreground">
          <T>
            Works with <Var>{collections.join(", ")}</Var>
          </T>
        </span>
      ) : null}
      <Button size="xs" variant="outline" className="mt-1 self-start" onClick={props.onAsk}>
        <T>New thread</T>
        <ArrowRightIcon aria-hidden />
      </Button>
    </div>
  );
}

export function AskEmployeeDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly employee: Employee;
  readonly onClose: () => void;
}) {
  const record = useAtomValue(
    companyBrainEnvironment.record({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        collection: CompanyBrainCollectionId.make(TEAM_COLLECTION),
        recordId: props.employee.recordId,
      },
    }),
  );
  const instructions = AsyncResult.getOrElse(record, () => null)?.body ?? "";
  const startBotThread = useStartBotThread();
  const [task, setTask] = useState("");
  const [starting, setStarting] = useState(false);
  const gt = useGT();

  const submit = async () => {
    if (task.trim() === "" || starting) return;
    setStarting(true);
    const started = await startBotThread(
      { environmentId: props.environmentId, id: props.projectId },
      props.employee,
      instructions,
      task,
    );
    setStarting(false);
    if (started) props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              New thread with <Var>{props.employee.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              <Var>{props.employee.name}</Var> works on it with their instructions and the company
              brain, and can message teammates for help.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            autoFocus
            aria-label={gt`What should they do?`}
            placeholder={gt`What should ${{ name: props.employee.name }} do?`}
            value={task}
            onChange={(event) => setTask(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
            }}
            rows={4}
          />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            <T context="verb">Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={task.trim() === "" || starting} onClick={() => void submit()}>
            <T context="verb">Start</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
