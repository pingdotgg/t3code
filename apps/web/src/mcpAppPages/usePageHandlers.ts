import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { McpAppHostRefusal } from "@t3tools/client-runtime/mcp-apps";
import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";

import type { McpAppFrameHandlers } from "../components/chat/McpAppFrame";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import type { PageMessageTarget } from "./PageMessageDialog";
import { resolveMcpAppPageLink } from "./pageLinks";

// The server's cap on what a thread app tells the agent.
const MODEL_CONTEXT_MAX_BYTES = 16 * 1024;

export interface PageMessageRequest {
  readonly text: string;
  readonly answer: (target: PageMessageTarget | null) => void;
}

/** The held context as a fenced block the message carries, labelled with the app. */
function pageMessagePrompt(text: string, appId: string, context: string | null) {
  if (context === null) return text;
  const longestRun = Math.max(0, ...(context.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${text}\n\n${fence}${appId}\n${context}\n${fence}`;
}

/**
 * How a page answers its app. A page has no thread: a message starts one in a project the user
 * confirms, carrying the latest model context the app set.
 */
export function usePageHandlers(input: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  readonly appId: string;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}): { readonly handlers: McpAppFrameHandlers; readonly messageRequest: PageMessageRequest | null } {
  const { environmentId, pageTool, appId } = input;
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const heldContext = useRef<string | null>(null);
  const [messageRequest, setMessageRequest] = useState<PageMessageRequest | null>(null);

  const chooseTarget = (text: string) =>
    new Promise<PageMessageTarget | null>((resolve) => {
      setMessageRequest({
        text,
        answer: (target) => {
          setMessageRequest(null);
          resolve(target);
        },
      });
    });

  const handlers: McpAppFrameHandlers = {
    sendMessage: async (text, stillCurrent) => {
      if (messageRequest !== null) {
        throw new McpAppHostRefusal({ message: "Another message is waiting for approval." });
      }
      const target = await chooseTarget(text);
      if (target === null) throw new McpAppHostRefusal({ message: "Declined by the user." });
      stillCurrent();
      const project =
        target._tag === "scratch" ? await openScratchProject(environmentId) : target.project;
      if (project === null) {
        throw new McpAppHostRefusal({ message: "The scratch project could not be opened." });
      }
      await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
        prompt: pageMessagePrompt(text, appId, heldContext.current),
      });
    },
    updateModelContext: async (context) => {
      const texts: Array<string> = [];
      for (const block of context.content ?? []) {
        const text = (block as { readonly type?: unknown; readonly text?: unknown }).text;
        if ((block as { readonly type?: unknown }).type !== "text" || typeof text !== "string") {
          throw new McpAppHostRefusal({ message: "Only text model context is supported." });
        }
        texts.push(text);
      }
      if (context.structuredContent !== undefined) {
        texts.push(JSON.stringify(context.structuredContent));
      }
      const text = texts.join("\n");
      if (new TextEncoder().encode(text).byteLength > MODEL_CONTEXT_MAX_BYTES) {
        throw new McpAppHostRefusal({ message: "Model context is too large." });
      }
      heldContext.current = text === "" ? null : text;
    },
    openLink: async (url) => {
      if (/^https?:\/\//i.test(url)) {
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      const target = resolveMcpAppPageLink(input.state, url, pageTool, input.hidden);
      if (target === undefined) {
        throw new McpAppHostRefusal({ message: "That page is not available." });
      }
      await navigate({
        to: "/$environmentId/pages/$pageTool",
        params: { environmentId, pageTool: target.pageTool },
        search: target.rowId === null ? {} : { row: target.rowId },
      });
    },
  };
  return { handlers, messageRequest };
}
