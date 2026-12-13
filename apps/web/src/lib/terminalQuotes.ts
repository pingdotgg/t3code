import { stageSnapshot } from "./citationSnapshots";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  MessageId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { knownTerminalSessionsAtom } from "../state/terminalSessions";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import type { GhosttyTerminalSurface } from "../terminal/ghostty/surface";

interface TerminalSource extends ScopedThreadRef {
  terminalId: string;
  terminal: GhosttyTerminalSurface;
  revision: string | null;
}

export function terminalQuote(input: TerminalSource, title: string): AssistantCitation | null {
  const { terminal, environmentId, threadId, terminalId, revision } = input;
  const text = terminal.getSelection();
  if (!text.trim() || text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return null;
  const range = terminal.getSelectionPosition();
  if (!range) return null;
  const { start, end } = range;
  const citation: AssistantCitation = {
    version: 1,
    environmentId,
    threadId,
    messageId: MessageId.make(terminalId),
    source: {
      kind: "terminal",
      title,
      line: start.y + 1,
      region: `${terminal.isAlternateScreen() ? "alt" : "main"}:${start.x}:${start.y}:${end.x}:${end.y}`,
      ...(revision ? { revision } : {}),
    },
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
  };
  const context = terminal.selectionContext(range, text);
  if (context)
    stageSnapshot(citation, {
      runs: [
        { text: context.before, code: true },
        { text, mark: true, code: true },
        { text: context.after, code: true },
      ],
      viewport: true,
    });
  return citation;
}

function key(ref: ScopedThreadRef, terminalId: string) {
  return JSON.stringify([ref.environmentId, ref.threadId, terminalId]);
}

const sources = new Map<string, TerminalSource>();
const pending = new Map<string, (source: TerminalSource | null) => void>();

export function registerTerminalQuoteSource(input: TerminalSource) {
  const id = key(input, input.terminalId);
  sources.set(id, input);
  pending.get(id)?.(input);
  return () => {
    if (sources.get(id) === input) sources.delete(id);
  };
}

export async function revealTerminalQuote(citation: AssistantCitation): Promise<boolean> {
  const { environmentId, threadId, messageId: terminalId, source } = citation;
  if (source?.kind !== "terminal") return false;
  const match = /^(alt|main):(\d+):(\d+):(\d+):(\d+)$/.exec(source.region ?? "");
  if (!match) return false;
  const ref = scopeThreadRef(environmentId, threadId);
  const id = key(ref, terminalId);
  const current = sources.get(id);
  if (current && source.revision && current.revision !== source.revision) return false;
  // A citation is untrusted. Never provision a terminal from a link, even for a stale tab.
  if (
    !current &&
    !appAtomRegistry
      .get(knownTerminalSessionsAtom(environmentId, threadId))
      ?.some(
        (session) => session.target.terminalId === terminalId && session.state.status === "running",
      )
  )
    return false;
  const panels = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(panels.byThreadKey, ref).surfaces.find(
    (surface) => surface.kind === "terminal" && surface.terminalIds.includes(terminalId),
  );
  if (panel) {
    panels.activateTerminal(ref, panel.id, terminalId);
    panels.activateSurface(ref, panel.id);
  } else {
    const drawer = useTerminalUiStateStore.getState();
    if (
      !selectThreadTerminalUiState(drawer.terminalUiStateByThreadKey, ref).terminalIds.includes(
        terminalId,
      )
    )
      return false;
    drawer.setActiveTerminal(ref, terminalId);
    drawer.setTerminalOpen(ref, true);
  }
  // Inactive tabs mount Ghostty asynchronously and replay the attached session first.
  const target =
    sources.get(id) ??
    (await new Promise<TerminalSource | null>((resolve) => {
      pending.get(id)?.(null);
      const timer = setTimeout(() => finish(null), 3000);
      function finish(value: TerminalSource | null) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      }
      pending.set(id, finish);
    }));
  if (
    !target ||
    sources.get(id) !== target ||
    (source.revision && target.revision !== source.revision)
  )
    return false;
  if (target.terminal.isAlternateScreen() !== (match[1] === "alt")) return false;
  return target.terminal.revealSelection(
    {
      start: { x: Number(match[2]), y: Number(match[3]) },
      end: { x: Number(match[4]), y: Number(match[5]) },
    },
    citation.text,
  );
}
