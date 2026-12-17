import type { JiraAgentAccount, JiraAgentStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  jiraAgentAccountsNeedingReconnect,
  jiraAgentChipStep,
  jiraAgentIndicatorState,
  jiraAgentIndicatorTone,
  jiraAgentIssueLink,
  jiraAgentRouteSummary,
  jiraAgentStateTone,
  jiraAgentTestCurrentStage,
  jiraAgentTestStageLabel,
  jiraAgentTestStages,
  jiraAgentWebhookNeedsUpdate,
  jiraAgentWizardStepDone,
  jiraAgentTriggerSummary,
} from "./presentation.ts";

const account = (patch: Partial<JiraAgentAccount> = {}): JiraAgentAccount => ({
  accountId: null,
  displayName: "J4 Bot",
  jiraUserId: "abc",
  site: "acme.atlassian.net",
  siteUrl: "https://acme.atlassian.net",
  botOnly: true,
  status: "connected",
  webhook: {
    mode: "none",
    hookPath: null,
    hookUrl: null,
    secretSet: false,
    registered: false,
    publicUrlChanged: false,
    canRegister: null,
    lastDeliveryAt: null,
  },
  addedAt: "2026-01-01T00:00:00.000Z" as never,
  updatedAt: "2026-01-01T00:00:00.000Z" as never,
  ...patch,
});

const status = (patch: Partial<JiraAgentStatus> = {}): JiraAgentStatus => ({
  state: "ready",
  blockedBy: null,
  blockedReason: null,
  blockedReasonCode: null,
  enabled: true,
  publicUrl: null,
  publicUrlCheck: null,
  accounts: [],
  routes: [],
  resumeStep: "account",
  webhookEvents: [],
  test: {
    sessionId: null,
    eventReceived: false,
    via: null,
    commentPosted: false,
    workStarted: false,
    threadId: null,
    pipelineRunId: null,
    error: null,
  },
  ...patch,
});

describe("jira agent presentation", () => {
  it("reads ended as stopped and picks tones", () => {
    expect(jiraAgentIndicatorState("ended")).toBe("stopped");
    expect(jiraAgentIndicatorTone("awaiting-input")).toBe("warning");
    expect(jiraAgentStateTone("needs-reconnect")).toBe("warning");
    expect(jiraAgentChipStep("needs-reconnect")).toBe("account");
    expect(jiraAgentChipStep("ready")).toBeUndefined();
  });

  it("links the issue only when the server sent a url", () => {
    expect(jiraAgentIssueLink({ issueKey: "ENG-1", url: "https://x/browse/ENG-1" }).href).toBe(
      "https://x/browse/ENG-1",
    );
    expect(jiraAgentIssueLink({ issueKey: "ENG-1", url: "" }).href).toBeNull();
  });

  it("finds accounts that need a reconnect", () => {
    const s = status({ accounts: [account(), account({ status: "needs-reconnect" })] });
    expect(jiraAgentAccountsNeedingReconnect(s)).toHaveLength(1);
  });

  it("ticks wizard steps from server state", () => {
    expect(jiraAgentWizardStepDone(status(), "account")).toBe(false);
    expect(jiraAgentWizardStepDone(status({ accounts: [account()] }), "account")).toBe(true);
    expect(
      jiraAgentWizardStepDone(
        status({ accounts: [account({ status: "needs-reconnect" })] }),
        "account",
      ),
    ).toBe(false);
  });

  it("orders test stages and names the channel", () => {
    const test = {
      eventReceived: true,
      commentPosted: false,
      workStarted: false,
      via: "poll",
    } as const;
    expect(jiraAgentTestStages(test).map((stage) => stage.done)).toEqual([true, false, false]);
    expect(jiraAgentTestCurrentStage(test)).toBe("comment");
    expect(jiraAgentTestStageLabel("event", test)).toContain("polling");
    expect(jiraAgentTestStageLabel("event", { via: "webhook" })).toContain("webhook");
  });

  it("flags a webhook that needs a new URL", () => {
    const stale = account({
      webhook: { ...account().webhook, mode: "registered", publicUrlChanged: true },
    });
    expect(jiraAgentWebhookNeedsUpdate(stale)).toBe(true);
    expect(jiraAgentWebhookNeedsUpdate(account())).toBe(false);
  });

  it("summarises bot-only and shared accounts and routes", () => {
    expect(jiraAgentTriggerSummary({ botOnly: true })).toContain("Assignment");
    expect(jiraAgentTriggerSummary({ botOnly: false })).not.toContain("Assignment");
    const route = {
      projectKey: "ENG",
      projectName: "Engineering",
      projectId: null,
      allowedPeople: [],
      enabled: true,
    };
    const noNames = { project: null, pipeline: null, runtime: null };
    expect(jiraAgentRouteSummary(route, noNames)).toBe(
      "ENG · Engineering · From issue tracker binding · Chat · Anyone with access",
    );
    expect(
      jiraAgentRouteSummary(
        { ...route, projectId: "project-1" as never },
        { project: "Web app", pipeline: "Ship it", runtime: "Full access" },
      ),
    ).toBe("ENG · Engineering · Web app · Pipeline Ship it · Full access · Anyone with access");
    expect(jiraAgentRouteSummary({ ...route, enabled: false }, noNames)).toBe(
      "ENG · Engineering · Not allowed",
    );
  });
});
