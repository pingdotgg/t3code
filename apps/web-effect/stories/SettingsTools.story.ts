import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { project } from "../testkit/FakeServer.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const toolsApp = (primary: Omit<PlayHost, "environmentId"> = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/settings/tools",
      primary: {
        ...primary,
        serverConfig: {
          ...primary.serverConfig,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            ...primary.serverConfig?.settings,
          },
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect("an agent's server T3 turned off turns back on for agents", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;
    const turnOn = HtmlLocator.role("button", {
      name: "Turn Linear back on for agents in T3 Code",
    });
    yield* play.expect(turnOn).toExist();
    yield* play
      .expect(
        HtmlLocator.role("button", { name: "Turn plugin-docs back on for agents in T3 Code" }),
      )
      .toExist();
    yield* play.click(turnOn);
    yield* play.expect(turnOn).toBeAbsent();
    assert.deepStrictEqual(host.serverConfig.settings.disabledAgentMcpServers, ["plugin-docs"]);
  }).pipe(
    Effect.provide(
      toolsApp({
        serverConfig: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            disabledAgentMcpServers: ["Linear", "plugin-docs"],
          },
        },
      }),
    ),
  ),
);

const http = (url: string) => ({
  enabled: true,
  transport: { type: "http" as const, url, headers: [] },
});
const stdio = (command: string) => ({
  enabled: true,
  transport: { type: "stdio" as const, command, args: [], env: [] },
});
const dialogButton = (name: string) =>
  Locator.inside(Locator.attr("data-slot", "dialog-footer"), HtmlLocator.role("button", { name }));

it.effect(
  "a server signs in through the pasted callback, and an agent's server is added to T3",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(HtmlLocator.role("button", { name: "Sign in to tracker" }));
      yield* play.expect(Locator.text("Open sign-in page", { exact: false })).toExist();
      yield* play.type(
        HtmlLocator.label("Address of the page your browser opened"),
        "http://localhost:1455/callback?code=abc",
      );
      yield* play.click(dialogButton("Finish sign-in"));
      yield* play.expect(HtmlLocator.role("button", { name: "Sign out of tracker" })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Add Linear to T3 Code" }));
      yield* play.expect(Locator.text("Add linear to T3 Code", { exact: false })).toExist();
      yield* play.click(dialogButton("Add server"));
      // A server added at an address starts its sign-in once the environment says it offers one.
      yield* play.expect(Locator.text("Sign in to linear", { exact: false })).toExist();
      yield* play.click(dialogButton("Cancel"));
      yield* play.expect(HtmlLocator.role("heading", { name: "Signed in" })).toExist();
      yield* play.expect(HtmlLocator.role("heading", { name: "Needs sign-in" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Add Linear to T3 Code" }))
        .toHaveCount(0);
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.mcpServers).toSorted(), [
        "linear",
        "tracker",
      ]);
    }).pipe(
      Effect.provide(
        toolsApp({
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: { [McpServerName.make("tracker")]: http("https://tracker.example/mcp") },
            },
          },
          tools: {
            agentServers: [
              {
                name: "Linear",
                transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
                valuesToEnter: [],
                dropped: [],
                sources: [
                  {
                    agent: "Codex",
                    driver: ProviderDriverKind.make("codex"),
                    file: "~/.codex/config.toml",
                  },
                ],
              },
            ],
          },
        }),
      ),
    ),
);

const projectKey = (id: string, workspaceRoot: string) =>
  encodeURIComponent(
    scopeProjectKey({
      environmentId: PRIMARY_ENVIRONMENT_ID,
      id: ProjectId.make(id),
      workspaceRoot,
    } as ProjectItem),
  );

it.effect(
  "a project's own MCP servers show for that project with their sign-in, and the environment's stay read-only (#53674)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("This project's servers", { exact: false })).toExist();
      yield* play
        .expect(Locator.text("Only agents working in this project get these.", { exact: false }))
        .toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove docs from T3 Code" }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Edit docs" })).toHaveCount(0);
      yield* play
        .expect(
          Locator.text(
            "These servers apply to the whole environment. Select All projects to change them.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Sign in to docs" }));
      yield* play.expect(Locator.text("Open sign-in page", { exact: false })).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.tools.signIns.map((input) => [input.server, input.projectId]),
        [["docs", "proj-1"]],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/settings/tools?project=${projectKey("proj-1", "/workspace/codething-mvp")}`,
            primary: {
              serverConfig: {
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [ProjectId.make("proj-1")]: {
                      mcpServers: {
                        [McpServerName.make("docs")]: http("https://docs.example/mcp"),
                      },
                    },
                  },
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a project's own command server is edited from its row, and its startup saves on the project (#64122)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(HtmlLocator.role("button", { name: "Edit docs" }));
      yield* play
        .expect(Locator.text("Only agents working in this project get it.", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Add argument" }));
      yield* play.type(HtmlLocator.label("Argument 1"), "--project");
      yield* play.click(HtmlLocator.role("switch", { name: "Start with every session" }));
      yield* play.click(dialogButton("Save"));
      yield* play.expect(dialogButton("Save")).toHaveCount(0);
      const docs =
        host.serverConfig.settings.projectSettingsOverrides[ProjectId.make("proj-1")]?.mcpServers?.[
          "docs"
        ];
      assert.deepStrictEqual(docs?.transport, {
        type: "stdio",
        command: "docs-mcp",
        args: ["--project"],
        env: [],
      });
      assert.isTrue(docs?.eager);
      assert.deepStrictEqual(host.serverConfig.settings.eagerMcpServers, []);
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.mcpServers), []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/settings/tools?project=${projectKey("proj-1", "/workspace/codething-mvp")}`,
            primary: {
              capabilities: { ...DEFAULT_CAPABILITIES, projectMcpServerEdits: true },
              serverConfig: {
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [ProjectId.make("proj-1")]: {
                      mcpServers: { [McpServerName.make("docs")]: stdio("docs-mcp") },
                    },
                  },
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const approval = (projectId: string, tool: string) => ({
  projectId: ProjectId.make(projectId),
  instanceId: ProviderInstanceId.make("codex"),
  server: "t3-code" as const,
  tool,
});

it.effect(
  "a project's remembered T3 Code tool approvals revoke one by one or all, leaving other projects' (#56425)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.expect(Locator.text("2 always allowed", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /T3 Code tools/ }));
      yield* play.expect(Locator.text("t3_thread_list", { exact: false })).toBeAbsent();
      yield* play.click(
        HtmlLocator.role("button", {
          name: "Revoke approval for t3_thread_launch · codething-mvp · Codex",
        }),
      );
      yield* play.expect(Locator.text("1 always allowed", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Reset all" }));
      yield* play.expect(Locator.text("always allowed", { exact: false })).toBeAbsent();
      assert.deepStrictEqual(host.serverConfig.settings.codexMcpToolApprovals, [
        approval("proj-2", "t3_thread_list"),
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: `/settings/tools?project=${projectKey("proj-1", "/workspace/codething-mvp")}`,
            primary: {
              shell: {
                projects: [
                  project({ id: "proj-1" }),
                  project({ id: "proj-2", title: "website", workspaceRoot: "/workspace/website" }),
                ],
              },
              serverConfig: {
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  codexMcpToolApprovals: [
                    approval("proj-1", "t3_thread_launch"),
                    approval("proj-1", "t3_thread_read"),
                    approval("proj-2", "t3_thread_list"),
                  ],
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a command server is set to start with every session from its dialog, and saves only when changed (#64068)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const eager = HtmlLocator.role("switch", { name: "Start with every session" });
      // The switch is in the dialog now, not on the rows.
      yield* play.expect(eager).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Edit files" }));
      yield* play.expect(eager).toHaveAttribute("aria-checked", "false");
      yield* play.click(eager);
      yield* play.click(dialogButton("Save"));
      yield* play.expect(eager).toHaveCount(0);
      assert.deepStrictEqual(host.serverConfig.settings.eagerMcpServers, ["files"]);

      yield* play.click(HtmlLocator.role("button", { name: "Edit files" }));
      yield* play.expect(eager).toHaveAttribute("aria-checked", "true");
    }).pipe(
      Effect.provide(
        toolsApp({
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: { [McpServerName.make("files")]: stdio("files-mcp") },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a command server's arguments are a list of rows, and lines typed into one become a row each (#64285)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(HtmlLocator.role("button", { name: "Edit files" }));
      yield* play.expect(HtmlLocator.label("Argument 1")).toHaveValue("--root");
      yield* play.click(HtmlLocator.role("button", { name: "Add argument" }));
      yield* play.type(HtmlLocator.label("Argument 2"), "--watch\n\n/workspace");
      yield* play.expect(HtmlLocator.label("Argument 3")).toHaveValue("/workspace");
      yield* play.click(HtmlLocator.role("button", { name: "Remove argument 1" }));
      yield* play.click(dialogButton("Save"));
      yield* play.expect(HtmlLocator.label("Argument 1")).toHaveCount(0);
      assert.deepStrictEqual(host.serverConfig.settings.mcpServers["files"]?.transport, {
        type: "stdio",
        command: "files-mcp",
        args: ["--watch", "/workspace"],
        env: [],
      });
    }).pipe(
      Effect.provide(
        toolsApp({
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                [McpServerName.make("files")]: {
                  enabled: true,
                  transport: { type: "stdio", command: "files-mcp", args: ["--root"], env: [] },
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a server whose certificate T3 couldn't verify says so, and one that didn't answer stays Unreachable (#62200)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // Each row carries its note twice, for the narrow and the wide table.
      yield* play.expect(Locator.text("Untrusted certificate", { exact: false })).toHaveCount(2);
      yield* play.expect(Locator.text("Unreachable", { exact: false })).toHaveCount(2);
    }).pipe(
      Effect.provide(
        toolsApp({
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                [McpServerName.make("intranet")]: http("https://intranet.corp/mcp"),
                [McpServerName.make("offline")]: http("https://offline.example/mcp"),
              },
            },
          },
          tools: { unreachable: { intranet: "untrusted-certificate", offline: "no-answer" } },
        }),
      ),
    ),
);
