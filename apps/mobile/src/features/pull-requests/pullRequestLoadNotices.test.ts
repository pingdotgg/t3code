import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupPullRequestLoadNotices,
  simplifyPullRequestErrorMessage,
} from "./pullRequestLoadNotices";

const t = (message: string, values?: Record<string, string | number>) =>
  message.replace(/\{(\w+)\}/g, (_, key: string) => String(values?.[key] ?? ""));

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

describe("simplifyPullRequestErrorMessage", () => {
  it("normalizes offline transport errors", () => {
    expect(simplifyPullRequestErrorMessage("Failed to fetch remote environment endpoint", t)).toBe(
      "Connection offline",
    );
    expect(
      simplifyPullRequestErrorMessage(
        "无法获取远程环境端点 http://10.0.2.2:3773（TypeError: Failed to fetch）。",
        t,
      ),
    ).toBe("Connection offline");
    expect(
      simplifyPullRequestErrorMessage(
        "HttpClientError: Transport error (GET http://10.0.2.2:3773/api)",
        t,
      ),
    ).toBe("Connection offline");
    expect(simplifyPullRequestErrorMessage("Environment is not connected", t)).toBe(
      "Connection offline",
    );
    expect(simplifyPullRequestErrorMessage("环境未连接。", t)).toBe("Connection offline");
  });

  it("keeps other error messages intact", () => {
    expect(simplifyPullRequestErrorMessage("Rate limit exceeded", t)).toBe("Rate limit exceeded");
  });
});

describe("groupPullRequestLoadNotices", () => {
  it("returns empty when there are no sign-in issues or errors", () => {
    expect(groupPullRequestLoadNotices({ signIns: [], errors: [], t })).toEqual({
      kind: "empty",
    });
  });

  it("keeps a single sign-in notice directly accessible when there are no other errors", () => {
    const signIn = {
      environmentId: envA,
      environmentLabel: "Gmac",
      issue: "expired" as const,
      connected: true,
    };
    expect(groupPullRequestLoadNotices({ signIns: [signIn], errors: [], t })).toEqual({
      kind: "single-sign-in",
      signIn,
    });
  });

  it("collapses multiple sign-in notices into one expandable summary", () => {
    const signIns = [
      {
        environmentId: envA,
        environmentLabel: "Gmac",
        issue: "expired" as const,
        connected: true,
      },
      {
        environmentId: envB,
        environmentLabel: "CloudBox",
        issue: "unverified" as const,
        connected: false,
      },
    ];
    const plan = groupPullRequestLoadNotices({ signIns, errors: [], t });
    expect(plan.kind).toBe("collapsed");
    if (plan.kind !== "collapsed") return;
    expect(plan.summary).toBe("2 environments need sign-in");
    expect(plan.signIns).toEqual(signIns);
    expect(plan.errors).toEqual([]);
  });

  it("formats a single error with its label and simplified message", () => {
    const plan = groupPullRequestLoadNotices({
      signIns: [],
      errors: [
        {
          key: "env-a-offline",
          label: "Gmac",
          message: "ECONNREFUSED 127.0.0.1",
          hasProject: false,
        },
      ],
      t,
    });
    expect(plan).toEqual({
      kind: "collapsed",
      summary: "Gmac: Connection offline",
      signIns: [],
      errors: [{ key: "env-a-offline", label: "Gmac", message: "Connection offline" }],
    });
  });

  it("distinguishes environment-only errors from project errors", () => {
    const envPlan = groupPullRequestLoadNotices({
      signIns: [],
      errors: [
        { key: "1", label: "Env 1", message: "Transport error", hasProject: false },
        { key: "2", label: "Env 2", message: "HTTP 500", hasProject: false },
      ],
      t,
    });
    expect(envPlan.kind === "collapsed" && envPlan.summary).toBe(
      "2 environments could not load pull requests",
    );

    const chineseOfflinePlan = groupPullRequestLoadNotices({
      signIns: [],
      errors: [
        {
          key: "1",
          label: "Env 1",
          message: "无法获取远程环境端点 http://10.0.2.2:3773（HttpClientError）。",
          hasProject: false,
        },
        {
          key: "2",
          label: "Env 2",
          message: "环境未连接。",
          hasProject: false,
        },
      ],
      t,
    });
    expect(chineseOfflinePlan).toEqual({
      kind: "collapsed",
      summary: "2 environments could not load pull requests",
      signIns: [],
      errors: [
        { key: "1", label: "Env 1", message: "Connection offline" },
        { key: "2", label: "Env 2", message: "Connection offline" },
      ],
    });

    const projectPlan = groupPullRequestLoadNotices({
      signIns: [],
      errors: [
        { key: "1", label: "Repo A", message: "Forbidden", hasProject: true },
        { key: "2", label: "Env 2", message: "HTTP 500", hasProject: false },
      ],
      t,
    });
    expect(projectPlan.kind === "collapsed" && projectPlan.summary).toBe(
      "2 projects could not load pull requests",
    );
  });

  it("collapses sign-in issues and environment errors together while preserving every entry", () => {
    const signIn = {
      environmentId: envA,
      environmentLabel: "Gmac",
      issue: "expired" as const,
      connected: true,
    };
    const errors = Array.from({ length: 48 }, (_, index) => ({
      key: `env-${index}`,
      label: `Env ${index + 1}`,
      message: index === 0 ? "Network request failed" : `Error ${index + 1}`,
      hasProject: false,
    }));

    const plan = groupPullRequestLoadNotices({ signIns: [signIn], errors, t });
    expect(plan.kind).toBe("collapsed");
    if (plan.kind !== "collapsed") return;
    expect(plan.summary).toBe("49 pull request load issues · sign-in needed");
    expect(plan.signIns).toEqual([signIn]);
    expect(plan.errors).toHaveLength(48);
    expect(plan.errors[0]).toEqual({
      key: "env-0",
      label: "Env 1",
      message: "Connection offline",
    });
    expect(plan.errors[47]).toEqual({
      key: "env-47",
      label: "Env 48",
      message: "Error 48",
    });
  });
});
