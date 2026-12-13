import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type AgentToolsSkill,
  type EnvironmentId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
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
import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { CapyBadge } from "../CapyPage";
import { ExploreNotice, ExploreSection } from "./ExploreKit";

function providerLabel(provider: ServerProvider | undefined, fallback: string): string {
  return provider?.displayName ?? provider?.driver ?? fallback;
}

/** Skills are what the environment's provider agents can load, deduped by name. */
export function SkillsTab({
  environmentId,
  query,
}: {
  environmentId: EnvironmentId;
  query: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const tools = useEnvironmentQuery(
    serverEnvironment.toolsList({ environmentId, input: {} }),
    messages,
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const [open, setOpen] = useState<string | null>(null);
  const providerById = new Map(
    providers.map((provider) => [String(provider.instanceId), provider]),
  );
  const providersOf = (skill: AgentToolsSkill) =>
    skill.providers.map((id) => providerLabel(providerById.get(String(id)), String(id)));
  const detailsByName = new Map<string, ServerProviderSkill>();
  for (const provider of providers) {
    for (const skill of provider.skills) {
      if (!detailsByName.has(skill.name)) detailsByName.set(skill.name, skill);
    }
  }
  // Plugin skills are named `plugin-id:skill`; the part after the colon is what people read.
  const titleOf = (skill: AgentToolsSkill) =>
    detailsByName.get(skill.name)?.displayName ?? skill.name.split(":").pop() ?? skill.name;

  const normalizedQuery = query.trim().toLowerCase();
  const skills = (tools.data?.skills ?? [])
    .filter(
      (skill) =>
        normalizedQuery === "" ||
        skill.name.toLowerCase().includes(normalizedQuery) ||
        (skill.description ?? "").toLowerCase().includes(normalizedQuery),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const openSkill = skills.find((skill) => skill.name === open) ?? null;

  if (tools.data === null) {
    return <ExploreNotice>{tools.error ?? gt`Loading skills…`}</ExploreNotice>;
  }

  return (
    <ExploreSection title={gt`Skills on this environment`} count={skills.length}>
      <p className="-mt-1 mb-1 text-ui text-muted-foreground">
        <T>Agents see each name and description, and open a skill when a task matches.</T>
      </p>
      {skills.length === 0 ? (
        <ExploreNotice>
          {normalizedQuery ? gt`No skills match` : gt`No skills found for your providers`}
        </ExploreNotice>
      ) : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {skills.map((skill) => (
            <button
              key={skill.name}
              type="button"
              onClick={() => setOpen(skill.name)}
              className="flex min-w-0 items-center gap-3 px-4 py-3 text-left outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
                <BookOpenIcon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-ui font-medium text-foreground">
                    {titleOf(skill)}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {[detailsByName.get(skill.name)?.scope, ...providersOf(skill)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <span className="truncate text-ui text-muted-foreground">
                  {skill.description ?? gt`No description, so agents never pick it`}
                </span>
              </span>
              {skill.settingsEnabled ? null : <CapyBadge>{gt`Off`}</CapyBadge>}
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      )}
      {openSkill ? (
        <SkillDialog
          environmentId={environmentId}
          skill={openSkill}
          title={titleOf(openSkill)}
          providers={providersOf(openSkill)}
          paths={providers.flatMap((provider) =>
            provider.skills
              .filter((candidate) => candidate.name === openSkill.name)
              .map((candidate) => candidate.path),
          )}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </ExploreSection>
  );
}

function SkillDialog({
  environmentId,
  skill,
  title,
  providers,
  paths,
  onClose,
}: {
  environmentId: EnvironmentId;
  skill: AgentToolsSkill;
  title: string;
  providers: ReadonlyArray<string>;
  paths: ReadonlyArray<string>;
  onClose: () => void;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const setEnabled = async (enabled: boolean) => {
    if (settings === null) return;
    const others = settings.disabledSkills.filter((name) => name !== skill.name);
    setBusy(true);
    const result = await save({
      environmentId,
      input: { patch: { disabledSkills: enabled ? others : [...others, skill.name] } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not update skill` }));
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {title === skill.name ? null : (
            <code className="truncate font-mono text-xs text-muted-foreground">{skill.name}</code>
          )}
          <DialogDescription>
            <span className="line-clamp-6">
              {skill.description ?? gt`No description, so agents never pick it`}
            </span>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4 text-ui">
            <div className="flex items-center justify-between gap-4">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{gt`Available to agents`}</span>
                <span className="text-muted-foreground">
                  {gt`Turning it off hides it from every agent on this environment.`}
                </span>
              </div>
              <Switch
                checked={skill.settingsEnabled}
                disabled={busy || !canWrite || settings === null}
                aria-label={gt`Enable ${{ skill: skill.name }}`}
                onCheckedChange={(checked) => void setEnabled(checked)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="font-medium text-foreground">{gt`Providers`}</span>
              <div className="flex flex-wrap gap-1.5">
                {providers.map((provider) => (
                  <CapyBadge key={provider}>{provider}</CapyBadge>
                ))}
              </div>
            </div>
            {paths.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <span className="font-medium text-foreground">{gt`Files`}</span>
                {[...new Set(paths)].map((path) => (
                  <code
                    key={path}
                    className="truncate rounded-md bg-secondary px-2 py-1 font-mono text-xs text-muted-foreground"
                  >
                    {path}
                  </code>
                ))}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => copyToClipboard(`$${skill.name}`, undefined)}>
            <CopyIcon />
            {isCopied ? gt`Copied` : gt`Copy invocation`}
          </Button>
          <Button onClick={onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
