import {
  McpServerName,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { McpGatewayServers, McpGatewayServersInput } from "@t3tools/contracts/provider";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createMcpSignInNoticeAtoms, isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});

describe("createMcpSignInNoticeAtoms", () => {
  it("settles a requested notice from the list its thread's server is in", () => {
    const environmentId = EnvironmentId.make("environment");
    const projectId = ProjectId.make("project");
    const inProject = ThreadId.make("in-project");
    const elsewhere = ThreadId.make("elsewhere");
    const requests: Array<McpGatewayServersInput> = [];
    const notices = createMcpSignInNoticeAtoms({
      serverEnvironment: {
        settingsValueAtom: () =>
          Atom.make({
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: { tracker: saved },
            projectSettingsOverrides: { [projectId]: { mcpServers: { tracker: saved } } },
          }),
        mcpGatewayServers: ({ input }) =>
          Atom.make(() => {
            requests.push(input);
            const signIn = input.projectId === undefined ? "signed-out" : "signed-in";
            return AsyncResult.success<McpGatewayServers>({
              enabled: true,
              servers: [{ name: McpServerName.make("tracker"), summary: "", signIn }],
              ...input,
            });
          }),
      },
      mcpSignedInAtom: (_environmentId, { noticeAt }) => Atom.make(noticeAt === 0),
      threadShellAtom: ({ threadId }) =>
        Atom.make({ projectId: threadId === inProject ? projectId : ProjectId.make("other") }),
    });
    const registry = AtomRegistry.make();
    const signedIn = (threadId: ThreadId, noticeAt: number, requested = true) =>
      registry.get(
        notices.signedInAtom(environmentId, { threadId, server: "tracker", noticeAt, requested }),
      );

    // Neither a sign-in made from the notice itself nor another kind of notice needs a request.
    expect(signedIn(inProject, 0)).toBe(true);
    expect(signedIn(inProject, 1, false)).toBe(false);
    expect(requests).toEqual([]);

    expect(signedIn(inProject, 1)).toBe(true);
    expect(requests).toEqual([{ projectId }]);
    expect(signedIn(elsewhere, 1)).toBe(false);
  });
});
