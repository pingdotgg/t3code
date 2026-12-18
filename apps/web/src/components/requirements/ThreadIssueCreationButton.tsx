import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  isMeituanServiceEnabled,
  type EnvironmentId,
  type Issue,
  type IssueSource,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useProject } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { IssueCreateDialog } from "./IssueCreateDialog";

export function ThreadIssueCreationButton({
  environmentId,
  projectId,
  threadId,
  onIssueCreated,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
  onIssueCreated?: (
    issue: Issue,
    target: IssueSource & { readonly projectId: ProjectId },
  ) => Promise<void> | void;
}) {
  const t = useUiTranslation();
  const project = useProject({ environmentId, projectId });
  const sources = useEnvironmentQuery(
    sourceControlEnvironment.issueSources({ environmentId, input: { projectIds: [projectId] } }),
  );
  const canCreate = useAtomValue(
    sourceControlEnvironment.createIssue.permissionAtom(environmentId),
  );
  const canAssociate = useAtomValue(
    serverEnvironment.associateWorkItemIssue.permissionAtom(environmentId),
  );
  const associateIssue = useAtomCommand(serverEnvironment.associateWorkItemIssue);
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const options =
    sources.data?.[0]?.sources.filter(
      (source) => source.provider !== "meituan" || meituanEnabled,
    ) ?? [];
  const defaultProvider = options[0]?.provider ?? "github";
  if (!sources.isPending && options.length === 0) return null;
  return (
    <div className="space-y-1">
      <ThreadDetailsControl
        part="meta"
        aria-label={t("Create issue")}
        disabled={!canCreate || options.length === 0}
        onClick={() => {
          setFailed(null);
          setOpen(true);
        }}
      >
        <PlusIcon className="size-3.5" />
        {t("Create")}
      </ThreadDetailsControl>
      {sources.error ? (
        <p role="alert" className="px-2.5 text-xs text-destructive">
          {sources.error}
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="px-2.5 text-xs text-destructive">
          {failed}
        </p>
      ) : null}
      {open ? (
        <IssueCreateDialog
          environmentId={environmentId}
          provider={defaultProvider}
          projects={[{ id: projectId, title: project?.title ?? "" }]}
          initialProjectId={projectId}
          threadId={threadId}
          autoFillFromThread
          lockProject
          close={() => setOpen(false)}
          created={(issue, target) => {
            setOpen(false);
            setFailed(null);
            void (async () => {
              if (canAssociate) {
                const associated = await associateIssue({
                  environmentId,
                  input: {
                    projectId,
                    threadId,
                    issue: {
                      provider: target.provider,
                      repository: target.scope,
                      id: issue.id,
                      url: issue.url,
                    },
                    title: (issue.title ?? "").trim().slice(0, 300) || `#${issue.id}`,
                  },
                });
                if (associated._tag === "Failure") {
                  const error = squashAtomCommandFailure(associated);
                  setFailed(
                    error instanceof Error ? t(error.message) : t("Could not link the issue"),
                  );
                }
              }
              await onIssueCreated?.(issue, target);
            })();
          }}
        />
      ) : null}
    </div>
  );
}
