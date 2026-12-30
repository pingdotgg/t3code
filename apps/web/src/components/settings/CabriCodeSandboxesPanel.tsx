import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  hasSandboxEnded,
  isLiveSandbox,
  SANDBOX_STATUS_LABELS,
} from "@t3tools/client-runtime/state/cabricodeSandboxes";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeOrg,
  CabriCodeOrgId,
  CabriCodeSandbox,
  CabriCodeSandboxStatus,
  CabriCodeSandboxTemplateSummary,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type FormEvent, useId, useState } from "react";

import { cabricodeSandboxes } from "~/cloud/cabricodeSandboxes";
import { sharingOrganizationsAtom } from "~/cloud/cabricodeSharedThreads";
import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export const CLOUD_SANDBOXES_SECTION_ID = "cloud-sandboxes";

/** Enough to see why a launch failed. The dashboard has the rest. */
const ENDED_SHOWN = 3;

/** What the cloud takes for one, so that a typo never leaves the form. */
const BRANCH = String.raw`\s*(?![\-\/.])(?!.*\.\.)[^\s~^:?*\[\\]+\s*`;

const STATUS_VARIANTS: Record<CabriCodeSandboxStatus, ComponentProps<typeof Badge>["variant"]> = {
  provisioning: "info",
  running: "success",
  stopping: "warning",
  stopped: "outline",
  failed: "error",
};

export function CabriCodeSandboxesPanel() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <SandboxesSection />;
}

function SandboxesSection() {
  const gt = useGT();
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reload = useAtomRefresh(sharingOrganizationsAtom);
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const loaded = AsyncResult.isSuccess(organizations) ? organizations.value : null;
  if (loaded?.orgs.length === 0) return null;
  const org =
    loaded?.orgs.find(({ id }) => id === (pickedOrgId ?? loaded.defaultOrgId)) ?? loaded?.orgs[0];
  return (
    <SettingsSection
      id={CLOUD_SANDBOXES_SECTION_ID}
      title={gt`Cloud sandboxes`}
      description={gt`Short-lived machines from the templates your organization approved. They stop when they are idle for too long.`}
      headerAction={
        org !== undefined && loaded !== null && loaded.orgs.length > 1 ? (
          <Select value={org.id as string} onValueChange={setPickedOrgId}>
            <SelectTrigger aria-label={gt`Organization`}>
              <SelectValue>{org.name}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {loaded.orgs.map(({ id, name }) => (
                <SelectItem key={id} value={id as string}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      {org !== undefined ? (
        <OrgSandboxes key={org.id} org={org} />
      ) : AsyncResult.isFailure(organizations) ? (
        <LoadFailedRow onRetry={reload} />
      ) : (
        <SettingsRow title={gt`Loading…`} />
      )}
    </SettingsSection>
  );
}

function LoadFailedRow({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Could not load cloud sandboxes`}
      description={gt`Could not reach the server. Check your connection, then try again.`}
      control={
        <Button size="xs" variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      }
    />
  );
}

function OrgSandboxes({ org }: { readonly org: CabriCodeOrg }) {
  const gt = useGT();
  const templatesAtom = cabricodeSandboxes.templatesAtom(org.id);
  const sandboxesAtom = cabricodeSandboxes.sandboxesAtom(org.id);
  const templates = useAtomValue(templatesAtom);
  const sandboxes = useAtomValue(sandboxesAtom);
  const reloadTemplates = useAtomRefresh(templatesAtom);
  const reloadSandboxes = useAtomRefresh(sandboxesAtom);
  const choices = AsyncResult.getOrElse(templates, () => null);
  const rows = AsyncResult.getOrElse(sandboxes, () => null);
  const failed =
    (AsyncResult.isFailure(templates) && !templates.waiting) ||
    (AsyncResult.isFailure(sandboxes) && !sandboxes.waiting);
  return (
    <>
      {choices === null || rows === null ? (
        failed ? null : (
          <SettingsRow title={gt`Loading…`} />
        )
      ) : (
        <>
          {choices.length === 0 ? (
            <SettingsRow
              title={gt`No sandbox templates yet`}
              description={gt`An administrator of the organization adds them in the admin dashboard.`}
            />
          ) : org.role === "viewer" ? (
            <SettingsRow title={gt`Viewers cannot launch sandboxes`} />
          ) : (
            <LaunchRow orgId={org.id} templates={choices} />
          )}
          {rows
            .filter((sandbox) => !hasSandboxEnded(sandbox))
            .concat(rows.filter(hasSandboxEnded).slice(0, ENDED_SHOWN))
            .map((sandbox) => (
              <SandboxRow key={sandbox.id} sandbox={sandbox} />
            ))}
        </>
      )}
      {failed ? (
        <LoadFailedRow
          onRetry={() => {
            reloadTemplates();
            reloadSandboxes();
          }}
        />
      ) : null}
    </>
  );
}

interface Attempt {
  readonly busy: boolean;
  readonly error: string | null;
}
const IDLE: Attempt = { busy: false, error: null };

/** One request at a time, with what the cloud refused the last one for. */
function useAttempt() {
  const m = useMessages();
  const [attempt, setAttempt] = useState(IDLE);
  const run = async <A, E>(request: () => Promise<AtomCommandResult<A, E>>) => {
    setAttempt({ busy: true, error: null });
    const result = await request();
    setAttempt({
      busy: false,
      error:
        result._tag === "Success" || isAtomCommandInterrupted(result)
          ? null
          : sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
    });
    return result._tag === "Success" ? result.value : null;
  };
  return { ...attempt, run };
}

function LaunchRow({
  orgId,
  templates,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly templates: ReadonlyArray<CabriCodeSandboxTemplateSummary>;
}) {
  const gt = useGT();
  const id = useId();
  const launchSandbox = useAtomCommand(cabricodeSandboxes.launch, { reportFailure: false });
  const { busy, error, run } = useAttempt();
  const [pickedId, setPickedId] = useState<string | null>(null);
  const template = templates.find((choice) => choice.id === pickedId) ?? templates[0];
  if (template === undefined) return null;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const text = (name: string) => String(fields.get(name) ?? "").trim();
    const repoUrl = text("repoUrl");
    const branch = text("branch");
    const launched = await run(() =>
      launchSandbox({
        orgId,
        sandbox: {
          templateId: template.id,
          label: text("label"),
          ...(repoUrl ? { repoUrl } : {}),
          ...(branch ? { branch } : {}),
        },
      }),
    );
    // One that failed stays in the form, to try again.
    if (launched !== null && launched.status !== "failed") form.reset();
  };

  return (
    <SettingsRow title={gt`New sandbox`} description={template.description || undefined}>
      <form onSubmit={(event) => void submit(event)} className="space-y-3 py-3">
        <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label id={`${id}-template`} render={<span />}>
              <T>Template</T>
            </Label>
            <Select value={template.id} onValueChange={setPickedId} disabled={busy}>
              <SelectTrigger aria-labelledby={`${id}-template`}>
                <SelectValue>{template.name}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {templates.map((choice) => (
                  <SelectItem key={choice.id} value={choice.id}>
                    {choice.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-label`}>
              <T context="what a sandbox is called">Name</T>
            </Label>
            <Input
              id={`${id}-label`}
              name="label"
              required
              maxLength={120}
              pattern=".*\S.*"
              autoComplete="off"
              placeholder={gt`What it is for`}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-repo`}>
              <T>Repository URL (optional)</T>
            </Label>
            <Input
              id={`${id}-repo`}
              name="repoUrl"
              type="url"
              font="mono"
              maxLength={2048}
              autoComplete="off"
              placeholder="https://github.com/acme/web"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-branch`}>
              <T>Branch (optional)</T>
            </Label>
            <Input
              id={`${id}-branch`}
              name="branch"
              font="mono"
              maxLength={120}
              pattern={BRANCH}
              title={gt`A branch name, without spaces or a leading dash`}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? gt`Launching…` : gt`Launch sandbox`}
          </Button>
          {error !== null ? (
            <p role="alert" className="text-destructive text-xs">
              {error}
            </p>
          ) : null}
        </div>
      </form>
    </SettingsRow>
  );
}

function SandboxRow({ sandbox }: { readonly sandbox: CabriCodeSandbox }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const extendSandbox = useAtomCommand(cabricodeSandboxes.extend, { reportFailure: false });
  const stopSandbox = useAtomCommand(cabricodeSandboxes.stop, { reportFailure: false });
  const { busy, error, run } = useAttempt();
  const { label, orgId, status, stoppedAt, idleExpiresAt } = sandbox;
  const target = { orgId, instanceId: sandbox.id };
  const live = isLiveSandbox(sandbox);
  const atItsEnd = idleExpiresAt === sandbox.maxExpiresAt;
  const date = formatDateTimeTimestamp(stoppedAt ?? idleExpiresAt, timestampFormat);

  const confirmStop = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Stop “${{ label }}”? Whatever was not pushed from it is lost.`,
      { variant: "destructive" },
    );
    if (confirmed) await run(() => stopSandbox(target));
  };

  const facts = [
    sandbox.templateName,
    sandbox.repoUrl &&
      sandbox.repoUrl.replace("https://", "") + (sandbox.branch ? `#${sandbox.branch}` : ""),
    sandbox.environmentId !== null
      ? gt`Environment ${{ environment: sandbox.environmentId }}`
      : null,
    stoppedAt !== null
      ? gt`Ended ${{ date }}`
      : !live
        ? null
        : atItsEnd
          ? gt`Stops ${{ date }}`
          : gt`Stops ${{ date }} unless you extend it`,
  ];
  const problem = error ?? sandbox.errorMessage;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <span className="truncate">{label}</span>
          <Badge variant={STATUS_VARIANTS[status]}>{m(SANDBOX_STATUS_LABELS[status])}</Badge>
        </span>
      }
      description={facts.filter(Boolean).join(" · ")}
      status={
        problem !== null ? (
          <span
            role={error !== null ? "alert" : undefined}
            className="text-destructive [overflow-wrap:anywhere]"
          >
            {problem}
          </span>
        ) : null
      }
      control={
        live ? (
          <div className="flex items-center gap-1.5">
            {atItsEnd ? null : (
              <Button
                size="xs"
                variant="outline"
                aria-label={gt`Extend ${{ label }}`}
                disabled={busy}
                onClick={() => void run(() => extendSandbox(target))}
              >
                <T context="verb, let a cloud sandbox run for longer">Extend</T>
              </Button>
            )}
            <Button
              size="xs"
              variant="destructive-outline"
              aria-label={gt`Stop ${{ label }}`}
              disabled={busy}
              onClick={() => void confirmStop()}
            >
              <T context="verb, end a cloud sandbox">Stop</T>
            </Button>
          </div>
        ) : null
      }
    />
  );
}
