import { translateUi } from "@t3tools/shared/uiLocale";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { mSource, msg } from "gt-i18n";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionStatusText,
  connectionStatusTitle,
  environmentMcpUrl,
  presentConnectionState,
} from "./presentation.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
  ),
  enabled: true,
};

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
    ...overrides,
  };
}

describe("connection presentation", () => {
  it("copies the T3 Connect MCP address first, then the route this device is connected over", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => {
      const target = new BearerConnectionTarget({ ...TARGET, connectionId });
      return {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
      };
    };
    const lan = route("lan", "http://192.168.4.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const serve = route("serve", "https://machine.tailnet.ts.net/");
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, serve],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: tailnet.target })).toBe(
      "http://100.115.1.44:3773/mcp",
    );
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.4.53:3773/mcp");
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: lan.target,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 0,
          lastFailure: new ConnectionTransientError({
            reason: "session-pending",
            detail: "Waiting for the T3 Connect sign-in to load.",
          }),
        }),
      ),
    ).toEqual({
      phase: "connecting",
      error: "Waiting for the T3 Connect sign-in to load.",
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
    const awaitingApproval = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 1,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          verificationCode: "K7QM-2XFD",
          traceId: "trace-2",
        }),
      }),
    );
    expect(awaitingApproval).toEqual({
      phase: "reconnecting",
      error: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      traceId: "trace-2",
      awaitingApproval: true,
      verificationCode: "K7QM-2XFD",
    });
    expect(connectionStatusText(awaitingApproval)).toBe(
      "Waiting for approval on the host. Code: K7QM-2XFD",
    );
    expect(connectionStatusText(awaitingApproval, translateUi.bind(null, "zh-CN"))).toBe(
      "等待主机批准，验证码：K7QM-2XFD",
    );
    expect(connectionStatusTitle(awaitingApproval)).toBe("Waiting for approval");
    const t = translateUi.bind(null, "zh-CN");
    for (const [phase, english, chinese] of [
      ["available", "Available", "可用"],
      ["offline", "Offline", "离线"],
      ["connecting", "Connecting...", "正在连接…"],
      ["reconnecting", "Reconnecting...", "正在重新连接…"],
      ["connected", "Connected", "已连接"],
      ["unsupported", "Client not supported", "不支持此客户端"],
      ["error", "Connection failed", "连接失败"],
    ] as const) {
      const connection = { phase, error: null, traceId: null };
      expect(connectionStatusText(connection)).toBe(english);
      expect(connectionStatusText(connection, t)).toBe(chinese);
      expect(connectionStatusTitle(connection, t)).toBe(chinese);
    }
    const error = "SSH: /tmp/{host}";
    const localizedFailure = presentConnectionState(
      supervisorState({
        phase: "backoff",
        lastFailure: new ConnectionTransientError({
          reason: "transport",
          detail: "Socket closed.",
          i18nMessage: ["Socket closed."],
        }),
      }),
    );
    expect(
      connectionStatusText(localizedFailure, t, (encoded) =>
        mSource(encoded === "Socket closed." ? (msg("套接字已关闭。") as typeof encoded) : encoded),
      ),
    ).toBe("连接失败，正在重新连接… 原因：套接字已关闭。");
    expect(connectionStatusText({ phase: "reconnecting", error, traceId: null }, t)).toBe(
      `连接失败，正在重新连接… 原因：${error}`,
    );
    expect(connectionStatusText({ phase: "error", error, traceId: null }, t)).toBe(
      `连接失败，原因：${error}`,
    );
    expect(connectionStatusTitle({ phase: "reconnecting", error, traceId: null }, t)).toBe(
      "连接失败，正在重新连接…",
    );
    expect(connectionStatusTitle(awaitingApproval, t)).toBe("等待批准");
  });
});
