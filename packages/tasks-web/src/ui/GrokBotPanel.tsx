import { useCallback, useEffect, useRef, useState } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PlugIcon, XIcon } from "lucide-react";

import type { ExperimentalWebRightPanelSurfaceProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { openBots } from "../../../../apps/web/src/bots/openBots.ts";
import { GROK_BOT_URL } from "../../../../apps/web/src/components/preview/grokBot.ts";
import { openPreviewSession } from "../../../../apps/web/src/components/preview/openPreviewSession.ts";
import { PreviewPanel } from "../../../../apps/web/src/components/preview/PreviewPanel.tsx";
import { usePreviewSession } from "../../../../apps/web/src/components/preview/usePreviewSession.ts";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { useThreadPreviewState } from "../../../../apps/web/src/previewStateStore.ts";
import { previewEnvironment } from "../../../../apps/web/src/state/preview.ts";
import { useAtomCommand } from "../../../../apps/web/src/state/use-atom-command.ts";
import { GrokBotNative } from "./GrokBotNative.tsx";

/** The one Grok Bot page every chat shows. A browser tab lives under the chat that opened it. */
interface SharedSession {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly tabId: string;
}

const STORAGE_KEY = "cue.grokBot.sharedSession";
const MCP_HINT_DISMISSED_KEY = "cue.grokBot.mcpHintDismissed";

function readMcpHintDismissed(): boolean {
  try {
    return localStorage.getItem(MCP_HINT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function dismissMcpHint(): void {
  try {
    localStorage.setItem(MCP_HINT_DISMISSED_KEY, "1");
  } catch {}
}

function GrokBotMcpBanner(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState(readMcpHintDismissed);
  if (dismissed) return null;

  return (
    <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-2 text-xs">
      <div className="flex min-w-0 items-start gap-2 text-muted-foreground">
        <PlugIcon className="mt-0.5 size-3.5 shrink-0 text-foreground/70" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-foreground/90">
            {gt`Connect Grok Bot to Cue over MCP so it can read threads and run tasks.`}
          </p>
          <p className="text-2xs leading-snug text-muted-foreground">
            {gt`Optional third-party integration (not affiliated with xAI). Only accesses what you approve in MCP permissions.`}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="xs"
          variant="outline"
          onClick={() => void openBots(navigate, { app: "grok-bot", machine: props.environmentId })}
        >
          {gt`Connect via MCP`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Dismiss`}
          onClick={() => {
            dismissMcpHint();
            setDismissed(true);
          }}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function readShared(): SharedSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SharedSession) : null;
  } catch {
    return null;
  }
}

function writeShared(session: SharedSession): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {}
}

function GrokBotWebPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  const [shared, setShared] = useState(readShared);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const opening = useRef(false);
  const current = shared?.environmentId === props.environmentId ? shared : null;
  const ownerRef = scopeThreadRef(
    props.environmentId,
    ThreadId.make(current?.threadId ?? props.threadId),
  );
  usePreviewSession(ownerRef);
  const ownerState = useThreadPreviewState(ownerRef);
  const live = current !== null && ownerState.sessions[current.tabId] !== undefined;
  // Gone after a restart or when its chat was deleted: open it again under this chat.
  const needsOpen = !live && (current === null || ownerState.listLoaded);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the shared Grok Bot page once none is live
  useEffect(() => {
    if (!needsOpen || opening.current) return;
    opening.current = true;
    const threadRef = scopeThreadRef(props.environmentId, props.threadId);
    void openPreviewSession({ openPreview, threadRef, url: GROK_BOT_URL }).then((result) => {
      opening.current = false;
      if (result._tag !== "Success") return;
      const next = {
        environmentId: props.environmentId,
        threadId: props.threadId,
        tabId: result.value.tabId,
      };
      writeShared(next);
      setShared(next);
    });
  }, [needsOpen, openPreview, props.environmentId, props.threadId]);

  if (!live || current === null) {
    return <div className="flex min-h-0 flex-1 bg-background" />;
  }
  return <PreviewPanel mode="embedded" threadRef={ownerRef} tabId={current.tabId} visible />;
}

/** The Grok Bot Mac app itself on desktop; the grok.com page where the app cannot run. */
export default function GrokBotPanel(props: ExperimentalWebRightPanelSurfaceProps) {
  const bridge = window.desktopBridge?.grokBot;
  const [appMissing, setAppMissing] = useState(false);
  const onNotInstalled = useCallback(() => setAppMissing(true), []);
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <GrokBotMcpBanner environmentId={props.environmentId} />
      {bridge && !appMissing ? (
        <GrokBotNative bridge={bridge} onNotInstalled={onNotInstalled} />
      ) : (
        <GrokBotWebPanel {...props} />
      )}
    </div>
  );
}
