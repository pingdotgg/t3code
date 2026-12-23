import type { AgentMcpServer, McpServerConfig } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { environmentWriteFailure, matrixCount } from "./environmentMatrix.ts";
import { draftProblem, initialDraft } from "./mcpServerForm.ts";
import { environmentFormChoice, settleFormSave, toggleFormEnvironment } from "./environmentForm.ts";
import {
  addsWithoutForm,
  buildToolRows,
  saveServerDraftTo,
  toolAddSource,
  toolCellActions,
  toolDefinitionEdit,
  toolDefinitions,
  toolFormAddLock,
  toolFormDraft,
  toolFormTargets,
  toolNames,
  type ToolsEnvironment,
  writeToolAction,
  sameServerDraft,
} from "./toolsMatrix.ts";

const read = <A>(data: A | null, failed = false) => ({
  data,
  failure: failed ? { error: new Error("offline") } : null,
  pending: false,
});
const environment = (
  id: string,
  settings: Partial<ServerSettings>,
  overrides: Partial<ToolsEnvironment> = {},
): ToolsEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online: true,
  settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  policy: undefined,
  agentMcpServerUpdates: true,
  projectMcpServerEdits: true,
  canManage: true,
  canWriteSettings: true,
  gateway: read({ enabled: true, servers: [] }),
  agents: read({ servers: [] }),
  projects: new Map(),
  failures: [],
  ...overrides,
});
const http = (url: string, secret = false): McpServerConfig => ({
  enabled: true,
  transport: {
    type: "http",
    url,
    headers: secret
      ? [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }]
      : [],
  },
});
const copy = (name: string): AgentMcpServer => ({
  name,
  transport: { type: "stdio", command: "docs", args: [], env: [] },
  valuesToEnter: [],
  dropped: [],
  sources: [{ agent: "Claude", driver: "claudeAgent" as never, file: "~/.claude.json" }],
});

describe("tools matrix", () => {
  it("lists a server once across environments and keeps a project's own apart", () => {
    const projectId = ProjectId.make("p1");
    const environments = [
      environment(
        "a",
        {
          mcpServers: { docs: http("https://docs.example") },
          projectSettingsOverrides: {
            [projectId]: { mcpServers: { docs: http("https://own.example") } },
          },
        },
        { projects: new Map([[projectId, read({ enabled: true, projectId, servers: [] })]]) },
      ),
      environment("b", {}, { agents: read({ servers: [copy("Docs")] }) }),
    ];
    const group = {
      key: "g",
      label: "web",
      projects: [
        { environmentId: environments[0]!.environmentId, id: projectId, workspaceRoot: "/w" },
      ],
    };
    const rows = buildToolRows(environments, [group], null);
    expect(
      rows.map(({ name, detail, states }) => [
        name,
        detail,
        [...states.values()].map((s) => s.kind),
      ]),
    ).toEqual([
      ["docs", undefined, ["on", "found"]],
      ["docs", "web", ["on"]],
    ]);
  });

  it("edits a project's own server without touching the environment's", async () => {
    const projectId = ProjectId.make("p1");
    const stdio = (command: string): McpServerConfig => ({
      enabled: true,
      transport: { type: "stdio", command, args: [], env: [] },
    });
    const setup = (edits: boolean) => {
      const env = environment(
        "a",
        {
          eagerMcpServers: ["docs"],
          mcpServers: { docs: stdio("shared") },
          projectSettingsOverrides: { [projectId]: { mcpServers: { docs: stdio("own") } } },
        },
        { projectMcpServerEdits: edits },
      );
      const projects = [{ environmentId: env.environmentId, id: projectId, workspaceRoot: "/w" }];
      const rows = buildToolRows([env], [{ key: "g", label: "web", projects }], null);
      return { env, row: rows.find(({ project }) => project !== undefined)! };
    };
    const older = setup(false);
    expect(toolCellActions(older.row, older.row.cells[0]!, false).menu).toEqual(["remove"]);

    const { env, row } = setup(true);
    const edit = toolDefinitionEdit(toolDefinitions(row)[0]!, row.name, false)!;
    const draft = toolFormDraft(edit.mode, [env], edit.environmentIds);
    expect(draft).toMatchObject({ command: "own", eager: true });
    const patches: object[] = [];
    await saveServerDraftTo(
      [env],
      edit.mode,
      { ...draft, eager: false },
      () => ({
        signOut: async () => AsyncResult.success(undefined),
        save: async (patch) => {
          patches.push(patch);
          return AsyncResult.success(undefined);
        },
      }),
      () => env.settings,
    );
    expect(patches).toEqual([
      {
        setProjectMcpServer: { projectId, name: "docs", server: { ...stdio("own"), eager: false } },
      },
    ]);
  });

  it("adds a server to every checkout of a project, never leaving two definitions", async () => {
    const [first, second] = [ProjectId.make("p1"), ProjectId.make("p2")];
    const stdio = (command: string): McpServerConfig => ({
      enabled: true,
      transport: { type: "stdio", command, args: [], env: [] },
    });
    const env = (own: Record<string, McpServerConfig>) =>
      environment("a", {
        mcpServers: { tracker: stdio("shared") },
        projectSettingsOverrides: Object.fromEntries(
          Object.entries(own).map(([id, tracker]) => [id, { mcpServers: { tracker } }]),
        ),
      });
    const project = {
      key: "g",
      label: "web",
      projects: [first, second].map((id) => ({
        environmentId: EnvironmentId.make("a"),
        id,
        workspaceRoot: `/${id}`,
      })),
    };
    const mode = { kind: "add", project } as const;
    const draft = { ...initialDraft({ kind: "add" }, null), name: "tracker", command: "mine" };
    const none = env({});
    const save = async (target: ToolsEnvironment, failing?: ProjectId) => {
      const written: string[] = [];
      const outcome = await saveServerDraftTo(
        [target],
        mode,
        draft,
        () => ({
          signOut: async () => AsyncResult.success(undefined),
          save: async ({ setProjectMcpServer }) => {
            const { projectId } = setProjectMcpServer!;
            if (projectId === failing) return AsyncResult.failure(Cause.fail("offline"));
            written.push(projectId);
            return AsyncResult.success(undefined);
          },
        }),
        () => target.settings,
      );
      return { written, outcome };
    };
    expect((await save(none)).written).toEqual([first, second]);

    // The second checkout fails. The same draft can finish the save; a changed one can't.
    const { written, outcome } = await save(none, second);
    expect(written).toEqual([first]);
    const partial = env({ [first]: stdio("mine") });
    expect(toolNames(mode, [partial], draft)).toEqual(new Set());
    expect(toolNames(mode, [partial], { ...draft, command: "other" })).toEqual(
      new Set(["tracker"]),
    );
    expect((await save(partial)).written).toEqual([first, second]);

    // A checkout's own server is never replaced, and a write whose reply was lost still counts.
    expect(toolNames(mode, [env({ [first]: stdio("old") })], draft)).toEqual(new Set(["tracker"]));
    const choice = settleFormSave(
      environmentFormChoice([none.environmentId]),
      draft,
      new Set(),
      outcome,
      sameServerDraft,
    );
    const targets = (target: ToolsEnvironment) =>
      toolFormTargets(mode, [target, environment("b", {})], [], draft, choice);
    expect(targets(partial).landed).toBe(false);
    expect(targets(env({ [first]: stdio("mine"), [second]: stdio("mine") })).landed).toBe(true);

    // Only the project's environments are listed, and an older one, which drops the save, is locked.
    expect(targets(none).listed.map((entry) => entry.environment.label)).toEqual(["a"]);
    expect(toolFormAddLock(none, project)).toBeNull();
    expect(toolFormAddLock({ ...none, projectMcpServerEdits: false }, project)).not.toBeNull();
  });

  it("shows an environment that wasn't read as unknown, never as not added", () => {
    const environments = [
      environment("a", { mcpServers: { docs: http("https://docs.example") } }),
      environment("b", {}, { agents: read(null, true) }),
      environment("c", {}, { settings: null, canManage: false }),
    ];
    const [row] = buildToolRows(environments, [], null);
    expect([...row!.states.values()]).toEqual([
      { kind: "on" },
      { kind: "unknown", failed: true },
      { kind: "unknown", failed: false },
    ]);
    expect(matrixCount(row!, environments)).toBe("a");
  });

  it("asks again for secrets a server keeps on another environment", () => {
    const environments = [
      environment("a", { mcpServers: { docs: http("https://docs.example", true) } }),
      environment("b", {}),
    ];
    const [row] = buildToolRows(environments, [], null);
    const source = toolAddSource(row!, [environments[1]!.environmentId])!;
    expect(addsWithoutForm(source)).toBe(false);
    expect(draftProblem(initialDraft(source, null), new Set())).toMatchObject({ reason: "value" });
  });

  it("names what was saved and what wasn't when some environments fail", async () => {
    const saved = http("https://docs.example");
    const environments = ["a", "b"].map((id) => environment(id, { mcpServers: { docs: saved } }));
    const mode = { kind: "edit", name: "docs", config: saved } as const;
    const outcome = await saveServerDraftTo(
      environments,
      mode,
      initialDraft(mode, null),
      (id) => ({
        signOut: async () => AsyncResult.success(undefined),
        save: async () =>
          id === "a"
            ? AsyncResult.success(undefined)
            : AsyncResult.failure(Cause.fail(new Error("disk full"))),
      }),
      () => ({ ...DEFAULT_SERVER_SETTINGS, mcpServers: { docs: saved } }),
    );
    expect(outcome.saved.map(({ label }) => label)).toEqual(["a"]);
    expect(environmentWriteFailure(outcome, mSource)).toEqual({
      title: "Not saved on 1 environment",
      message: "b: disk full\nSaved on: a",
    });
  });

  it("counts a write that landed before the connection dropped as saved", () => {
    const id = EnvironmentId.make("a");
    const server = http("https://docs.example");
    const draft = {
      ...initialDraft({ kind: "add" }, null),
      name: "docs",
      kind: "http" as const,
      url: "https://docs.example",
    };
    const offline = environment("a", {}, { online: false, settings: null });
    const choice = settleFormSave<ToolsEnvironment, typeof draft>(
      environmentFormChoice([id]),
      draft,
      new Set(),
      {
        saved: [],
        failed: [{ environment: offline, reason: () => "dropped" }],
      },
      sameServerDraft,
    );
    const targets = (now: ToolsEnvironment, typed = draft) =>
      toolFormTargets({ kind: "add" }, [now], [id], typed, choice);

    const dropped = targets(offline);
    expect(dropped.waiting.map(({ picked }) => picked)).toEqual([true]);
    expect(dropped).toMatchObject({ complete: false, fixed: true });
    // Unticked, it frees the fields but still says the save may have reached it.
    const unticked = toolFormTargets(
      { kind: "add" },
      [offline],
      [],
      draft,
      toggleFormEnvironment(choice, id),
    );
    expect(unticked).toMatchObject({ fixed: false, failure: null });
    expect(unticked.listed[0]?.blocked).toContain("may have reached it");

    // Trying the others again while it's away must not forget that it may have landed.
    const other = environment("b", {});
    const retried = settleFormSave(
      choice,
      draft,
      new Set(),
      { saved: [other], failed: [] },
      sameServerDraft,
    );
    expect(retried.attempt?.outcome.failed.map(({ environment }) => environment.label)).toEqual([
      "a",
    ]);

    const back = environment("a", { mcpServers: { docs: server } });
    expect(targets(back)).toMatchObject({ complete: true, landed: true, failure: null });
    // Another server by that name, or a draft changed since, isn't what was sent.
    const different = environment("a", { mcpServers: { docs: http("https://other.example") } });
    expect(targets(different).complete).toBe(false);
    expect(targets(back, { ...draft, url: "https://new.example" }).complete).toBe(false);
  });

  it("turns off every spelling of a name on a server that takes the whole list", async () => {
    const legacy = environment(
      "a",
      { disabledAgentMcpServers: ["other"] },
      {
        agentMcpServerUpdates: false,
        agents: read({ servers: [copy("Linear Docs"), copy("linear-docs")] }),
      },
    );
    const row = buildToolRows([legacy], [], null).find(({ key }) => key === "linear-docs")!;
    const patches: unknown[] = [];
    await writeToolAction("agent-off", row, row.cells, () => ({
      signOut: async () => AsyncResult.success(undefined),
      save: async (patch) => {
        patches.push(patch);
        return AsyncResult.success(undefined);
      },
    }));
    expect(patches.at(-1)).toEqual({
      disabledAgentMcpServers: ["other", "Linear Docs", "linear-docs"],
    });
  });
});
