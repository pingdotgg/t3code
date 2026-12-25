import { useGT, useMessages, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  commentRunsFromText,
  commentsSupported,
  resolveSpaceAskTarget,
  spaceAskActionLabel,
  spaceAskErrorMessage,
  submitSpaceComment,
  type SpaceAskTarget,
} from "@t2code/client-runtime/spaces";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type { ThreadId } from "@t2code/contracts/baseSchemas";
import {
  SPACE_AGENT_ASK_LIMITS,
  type SpaceCommentDispatchMode,
  SpaceCommentDispatchResult,
  SpaceCommentMutationResult,
} from "@t2code/contracts/spaces";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironment } from "~/state/environments";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
} from "~/state/entities";
import { spacesEnvironment } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useSpaceCommentActions } from "../comments/useSpaceCommentActions";
import { useSpacesFeatures } from "../pageActions";
import { SpaceAgentModelPicker } from "./SpaceAgentModelPicker";
import { SpaceAskAgentSessionField } from "./SpaceAskAgentSessionField";
import { spaceAskAgentAtom, type SpaceAskAgentTarget } from "./askAgentState";
import { useSpaceTargetLabel } from "./askTargetLabel";
import { useSpaceAskTargetMemory } from "./askTargetStorage";

const QUICK_ACTIONS = ["improve", "shorten", "fix_grammar", "summarize", "translate"] as const;
type QuickAction = (typeof QUICK_ACTIONS)[number];

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.charCodeAt(max - 1);
  return text.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max);
}

function browserLanguageName(): string {
  try {
    const code = navigator.language.split("-")[0] ?? "";
    return code === "" ? "" : (new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? "");
  } catch {
    return "";
  }
}

export function SpaceAskAgentDialogHost() {
  const target = useAtomValue(spaceAskAgentAtom);
  if (target === null) return null;
  return (
    <SpaceAskAgentDialog
      key={JSON.stringify([target.environmentId, target.pageId, target.blockId, target.quote])}
      target={target}
      onClose={() => appAtomRegistry.set(spaceAskAgentAtom, null)}
    />
  );
}

function SpaceAskAgentDialog({
  target,
  onClose,
}: {
  readonly target: SpaceAskAgentTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveCopy = useMessages();
  const navigate = useNavigate();
  const { environmentId, pageId } = target;

  const capability = useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces;
  const supported = useSpacesFeatures(environmentId).agentAsk === true;
  const canAsk = useAtomValue(spacesEnvironment.askAgent.permissionAtom(environmentId));
  const ask = useAtomCommand(spacesEnvironment.askAgent, { reportFailure: false });
  const comments = useSpaceCommentActions(environmentId, pageId);
  const canKeep =
    target.comment !== undefined && commentsSupported(capability) && comments.writable;

  const { remembered, remember } = useSpaceAskTargetMemory();
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const shellsLoaded = useAllEnvironmentShellsBootstrapped();

  const [action, setAction] = useState<QuickAction | null>(null);
  const [language, setLanguage] = useState(browserLanguageName);
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<SpaceCommentDispatchMode>("edit");
  const [keep, setKeep] = useState(false);
  const [picked, setPicked] = useState<SpaceAskTarget | null>(null);
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<{ signature: string; requestId: string } | null>(null);

  const session =
    picked ??
    (shellsLoaded
      ? resolveSpaceAskTarget({ remembered, shells, projects, environmentId })
      : (remembered[environmentId] ?? null));
  const sessionLabel = useSpaceTargetLabel(environmentId, session);

  const trimmedPrompt = prompt.trim();
  const trimmedLanguage = language.trim();
  const ready =
    supported &&
    canAsk &&
    session !== null &&
    (trimmedPrompt !== "" || action !== null) &&
    (action !== "translate" || trimmedLanguage !== "");
  const keeping = keep && canKeep;

  const finish = (threadId: ThreadId, title: string) => {
    if (session !== null) remember(environmentId, session);
    toastManager.add({
      type: "success",
      title: gt`Sent to ${{ session: title }}`,
      actionProps: {
        children: gt`Open session`,
        onClick: () =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams({ environmentId, threadId }),
          }),
      },
    });
    onClose();
  };

  const sendAsComment = async (choice: SpaceAskTarget) => {
    const anchor = target.comment;
    if (anchor === undefined) return;
    const label = action === null ? "" : spaceAskActionLabel(action, resolveCopy);
    const detail = action === "translate" ? `${label} (${trimmedLanguage})` : label;
    const text = [detail, trimmedPrompt].filter((part) => part !== "").join(": ");
    const sent: { result?: SpaceCommentDispatchResult } = {};
    const { dispatchError } = await submitSpaceComment<SpaceCommentMutationResult>({
      write: () => comments.create(anchor.blockId, anchor.anchor, commentRunsFromText(text)),
      dispatch: async (saved) => {
        sent.result = await comments.dispatch(saved.commentId, { mode, target: choice });
      },
    });
    if (dispatchError !== null) {
      toastManager.add({
        type: "error",
        title: gt`The comment was saved, but sending it failed`,
        description: spaceAskErrorMessage(dispatchError, resolveCopy),
      });
      onClose();
      return;
    }
    if (sent.result !== undefined)
      finish(sent.result.dispatch.threadId, sessionLabel ?? gt`Session`);
  };

  const sendAsAsk = async (choice: SpaceAskTarget) => {
    const quote = clip(target.quote ?? "", SPACE_AGENT_ASK_LIMITS.maxQuoteChars);
    const input = {
      environmentId,
      pageId,
      ...(target.blockId === undefined ? {} : { blockId: target.blockId }),
      ...(quote === "" ? {} : { quote }),
      prompt: clip(trimmedPrompt, SPACE_AGENT_ASK_LIMITS.maxPromptChars),
      ...(action === null ? {} : { action }),
      ...(action === "translate" ? { language: trimmedLanguage } : {}),
      mode,
      target: choice,
      creationSource: "web",
      ...(choice.kind === "new" && model !== null ? { modelSelection: model } : {}),
    } as const;
    const signature = JSON.stringify(input);
    const requestId =
      pending.current?.signature === signature ? pending.current.requestId : randomUUID();
    pending.current = { signature, requestId };
    const result = await ask({ environmentId, input: { ...input, requestId } });
    if (result._tag === "Success") {
      pending.current = null;
      finish(result.value.threadId, sessionLabel ?? gt`Session`);
    } else if (!isAtomCommandInterrupted(result)) {
      throw squashAtomCommandFailure(result);
    }
  };

  const send = async () => {
    if (!ready || busy || session === null) return;
    setBusy(true);
    setError(null);
    const failure = await (keeping ? sendAsComment(session) : sendAsAsk(session)).then(
      () => null,
      (reason: unknown) => spaceAskErrorMessage(reason, resolveCopy),
    );
    setBusy(false);
    setError(failure);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Ask agent</T>
          </DialogTitle>
          <DialogDescription>
            {target.quote !== undefined ? (
              <span className="line-clamp-2 italic">{target.quote}</span>
            ) : target.blockId !== undefined ? (
              <T>About this block</T>
            ) : (
              <T>About this page</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Quick actions`}>
              {QUICK_ACTIONS.map((candidate) => (
                <Button
                  key={candidate}
                  size="xs"
                  variant={action === candidate ? "default" : "outline"}
                  aria-pressed={action === candidate}
                  disabled={busy}
                  onClick={() => setAction(action === candidate ? null : candidate)}
                >
                  {candidate === "translate"
                    ? gt`Translate…`
                    : spaceAskActionLabel(candidate, resolveCopy)}
                </Button>
              ))}
            </div>
            {action === "translate" ? (
              <Input
                size="sm"
                aria-label={gt`Language`}
                placeholder={gt`Language`}
                value={language}
                maxLength={64}
                disabled={busy}
                onChange={(event) => setLanguage(event.target.value)}
              />
            ) : null}
            <Input
              aria-label={gt`What should the agent do?`}
              placeholder={gt`What should the agent do?`}
              value={prompt}
              maxLength={SPACE_AGENT_ASK_LIMITS.maxPromptChars}
              disabled={busy}
              autoFocus
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (!event.shiftKey) void send();
                }
              }}
            />
            <ToggleGroup
              value={[mode]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "edit" || next === "message") setMode(next);
              }}
              aria-label={gt`What the session does`}
            >
              <ToggleGroupItem value="edit">
                <T>Edit the page</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="message">
                <T>Just ask</T>
              </ToggleGroupItem>
            </ToggleGroup>
            <SpaceAskAgentSessionField
              environmentId={environmentId}
              label={sessionLabel ?? gt`Add a project to start a session`}
              onPick={(next) => {
                setPicked(next);
                setModel(null);
              }}
            />
            {session?.kind === "new" && !keeping ? (
              <SpaceAgentModelPicker
                environmentId={environmentId}
                projectId={session.projectId}
                value={model}
                disabled={busy}
                onChange={setModel}
              />
            ) : null}
            {canKeep ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={keep} onCheckedChange={(checked) => setKeep(checked === true)} />
                <T>Keep as comment</T>
              </label>
            ) : null}
            {error === null ? null : (
              <p role="alert" className="text-destructive-foreground text-xs">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!ready || busy} onClick={() => void send()}>
            <T>Send</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
