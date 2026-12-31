import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ServerConfigIssue } from "@t3tools/contracts/server";
import {
  KEYBINDING_ISSUES_TOAST_LIMIT,
  keybindingIssueReason,
} from "@t3tools/client-runtime/keybinding-issues";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useMessages, T, useGT, Var } from "gt-react";

import { useOpenInPreferredEditor } from "../editorPreferences";
import { useEnvironmentScope } from "../state/session";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";
import { stackedThreadToast, toastManager } from "./ui/toast";

function KeybindingIssueSummary({ issue }: { issue: ServerConfigIssue }) {
  const m = useMessages();
  const gt = useGT();
  const reason = m(keybindingIssueReason(issue));
  if (issue.kind === "keybindings.malformed-config") return <span className="block">{reason}</span>;
  return (
    <span className="mt-1.5 block">
      <span className="flex min-w-0 items-center gap-1.5 text-foreground">
        <span className="truncate font-mono text-xs">
          {issue.entry?.command ?? gt`Entry ${{ position: issue.index + 1 }}`}
        </span>
        {issue.entry?.key ? (
          <span className="flex max-w-1/2 shrink-0">
            <Kbd>
              <span className="truncate">{issue.entry.key}</span>
            </Kbd>
          </span>
        ) : null}
      </span>
      <span className="block text-xs">{reason}</span>
    </span>
  );
}

export function KeybindingsConfigWarning({
  issues,
  environmentId,
  configPath,
  availableEditors,
  onShowInSettings,
}: {
  issues: ReadonlyArray<ServerConfigIssue>;
  environmentId: EnvironmentId | null;
  configPath: string | null;
  availableEditors: readonly EditorId[];
  onShowInSettings: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const canOpenEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors);

  const hiddenCount = issues.length - KEYBINDING_ISSUES_TOAST_LIMIT;

  return (
    <>
      {issues.slice(0, KEYBINDING_ISSUES_TOAST_LIMIT).map((issue) => (
        <KeybindingIssueSummary
          key={issue.kind === "keybindings.invalid-entry" ? issue.index : issue.kind}
          issue={issue}
        />
      ))}
      {hiddenCount > 0 ? (
        <span className="mt-1.5 block text-xs">{gt`${{ count: hiddenCount }} more`}</span>
      ) : null}
      <span className="mt-2.5 flex flex-wrap justify-end gap-1.5">
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpenEditor || !configPath || availableEditors.length === 0}
          onClick={async () => {
            if (!configPath) return;
            const result = await openInEditor(configPath);
            if (result._tag === "Success") return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Unable to open keybindings file`,
                description: thrownErrorMessage(error, m) ?? gt`Unknown error opening file.`,
              }),
            );
          }}
        >
          <T>
            Open <Var>keybindings.json</Var>
          </T>
        </Button>
        <Button size="xs" onClick={onShowInSettings}>
          <T>Show in Settings</T>
        </Button>
      </span>
    </>
  );
}
