import { m, type MessageResolver } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import {
  buildAgentActivityWidgetPayload,
  type AgentActivityWidgetSource,
} from "./agentActivityWidgetTimeline.ts";

export {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityProps,
  agentActivityText,
  type AgentActivityWidgetSource,
} from "./agentActivityWidgetTimeline.ts";

let lastPublished: {
  readonly source: AgentActivityWidgetSource;
  readonly publishedAt: number;
} | null = null;

export function publishAgentActivityWidget(
  source: AgentActivityWidgetSource,
  resolve: MessageResolver = m,
): void {
  const now = Date.now();
  lastPublished = { source, publishedAt: now };
  writeAgentActivityWidget(source, now, resolve);
}

export function republishAgentActivityWidget(resolve: MessageResolver = m): void {
  if (lastPublished === null) return;
  writeAgentActivityWidget(lastPublished.source, lastPublished.publishedAt, resolve);
}

function writeAgentActivityWidget(
  source: AgentActivityWidgetSource,
  now: number,
  resolve: MessageResolver,
): void {
  try {
    const { props, expiries } = buildAgentActivityWidgetPayload(source, now, resolve);
    t3Platform().setWidgetSnapshot("AgentActivity", JSON.stringify(props), expiries);
  } catch {
    // Non-fatal in test/headless environments without native widget host.
  }
}
