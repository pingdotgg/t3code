import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CURSOR_CONFIG_DIR: path.join(home, "cli") }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads each enabled provider instance's own home, not the default one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = (arg: string) => ({ command: "echo", args: [arg] });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "server-a": server("a") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".claude_personal"));
    yield* fs.writeFileString(
      path.join(home, ".claude_personal", ".claude.json"),
      JSON.stringify({ mcpServers: { "server-b": server("b") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.codex-default]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex-t3-native"));
    yield* fs.writeFileString(
      path.join(home, ".codex-t3-native", "config.toml"),
      '[mcp_servers.codex-native]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(servers.map(({ name }) => name).toSorted(), [
      "codex-native",
      "server-b",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("claude_personal")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "~/.claude_personal" },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "~/.codex-t3-native" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads CODEX_HOME's config for a shadow home with no home path, as Codex does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const codexHome = path.join(home, "data-codex");
    yield* fs.makeDirectory(codexHome);
    yield* fs.writeFileString(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.from-codex-home]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.from-default-home]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CODEX_HOME: codexHome }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["from-codex-home"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { setupMode: "existing", shadowHomePath: "~/.codex-work" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const serverNamesWith = (
  settings: (home: string) => Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    const { servers } = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.list),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
    return servers.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reads an instance turned off machine-wide but enabled for a project", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]: {
            providerInstances: { [ProviderInstanceId.make("claudeAgent")]: { enabled: true } },
          },
        },
      }),
      { ".claude.json": JSON.stringify({ mcpServers: { "project-only": { command: "echo" } } }) },
    );
    assert.deepStrictEqual(names, ["project-only"]);
  }),
);

it.effect("reads managed Codex's own home, not an instance CODEX_HOME it overrides", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
            environment: [{ name: "CODEX_HOME", value: `${home}/other`, sensitive: false }],
          },
        },
      }),
      {
        ".codex/config.toml": '[mcp_servers.managed-home]\ncommand = "echo"\n',
        "other/config.toml": '[mcp_servers.other-home]\ncommand = "echo"\n',
      },
    );
    assert.deepStrictEqual(names, ["managed-home"]);
  }),
);

it("keeps a Codex server with blank names, asking only for the header it keeps", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
env_vars = ["   ", " NOTES_HOME "]

[mcp_servers.api]
url = "https://api.example/mcp"

[mcp_servers.api.http_headers]
"   " = "sk-blank"
" X-Api-Key " = "sk-one"
"x-api-key" = "sk-two"

[mcp_servers.api.env_http_headers]
"" = "TENANT_ID"
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, valuesToEnter }) => ({ name, transport, valuesToEnter })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: [],
          env: [{ name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false }],
        },
        valuesToEnter: [],
      },
      {
        name: "api",
        transport: {
          type: "http",
          url: "https://api.example/mcp",
          headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
        },
        valuesToEnter: ["X-Api-Key header"],
      },
    ],
  );
});

it.effect("expands ~/ in an instance CLAUDE_CONFIG_DIR as Claude's launch does", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: "~/custom-claude", sensitive: false },
            ],
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      }),
      {
        "custom-claude/.claude.json": JSON.stringify({
          mcpServers: { "custom-home": { command: "echo" } },
        }),
      },
    );
    assert.deepStrictEqual(names, ["custom-home"]);
  }),
);

it.effect("names each instance's own servers, so two instances of one agent stay apart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const write = Effect.fn(function* (file: string, json: unknown) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), JSON.stringify(json));
    });
    const slack = { mcpServers: { slack: { command: "slack-mcp" } } };
    yield* write("work/.gemini/config/mcp_config.json", slack);
    yield* write(".cursor/mcp.json", slack);
    yield* write(".copilot/mcp-config.json", slack);
    yield* write(".fx/mcp.json", slack);
    yield* write("fx-b/mcp.json", { mcpServers: {} });
    yield* write("opencode-a/opencode.json", {
      mcp: { slack: { type: "local", command: ["slack-mcp"] }, old: { type: "local" } },
    });
    // A later file turns off what an earlier one set up, as OpenCode merges them.
    yield* write("opencode-a/opencode.jsonc", { mcp: { old: { enabled: false } } });
    yield* write("opencode-b/opencode.json", {});
    yield* write(".claude.json", {
      mcpServers: { notes: { command: "notes-mcp" }, off: { command: "off", disabled: true } },
      projects: {
        "/repo": { mcpServers: { here: { command: "here" } } },
        "/other": { mcpServers: { elsewhere: { command: "elsewhere" } } },
      },
    });
    const instance = (driver: string, name?: string, value?: string) => ({
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      ...(name === undefined || value === undefined
        ? {}
        : { environment: [{ name, value: path.join(home, value), sensitive: false }] }),
    });
    const names = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.namesByInstance("/repo")),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("claudeAgent")]: instance("claudeAgent"),
                [ProviderInstanceId.make("codex")]: { ...instance("codex"), enabled: false },
                [ProviderInstanceId.make("agy_work")]: instance("antigravity", "HOME", "work"),
                [ProviderInstanceId.make("agy_home")]: instance("antigravity", "HOME", "private"),
                [ProviderInstanceId.make("cursor")]: instance("cursor"),
                [ProviderInstanceId.make("cursor_b")]: instance("cursor", "HOME", "private"),
                [ProviderInstanceId.make("copilot")]: instance("githubCopilot"),
                [ProviderInstanceId.make("copilot_b")]: instance(
                  "githubCopilot",
                  "HOME",
                  "private",
                ),
                [ProviderInstanceId.make("fx")]: instance("fx"),
                [ProviderInstanceId.make("fx_b")]: instance("fx", "FX_HOME", "fx-b"),
                [ProviderInstanceId.make("opencode_a")]: instance(
                  "opencode",
                  "OPENCODE_CONFIG_DIR",
                  "opencode-a",
                ),
                [ProviderInstanceId.make("opencode_b")]: instance(
                  "opencode",
                  "OPENCODE_CONFIG_DIR",
                  "opencode-b",
                ),
              },
            }),
          ),
        ),
      ),
    );
    const of = (id: string) => names.get(ProviderInstanceId.make(id));
    assert.deepStrictEqual(of("claudeAgent"), ["here", "notes"]);
    assert.deepStrictEqual(of("agy_work"), ["slack"]);
    assert.deepStrictEqual(of("agy_home"), []);
    assert.deepStrictEqual(of("cursor"), ["slack"]);
    assert.deepStrictEqual(of("cursor_b"), []);
    assert.deepStrictEqual(of("copilot"), ["slack"]);
    assert.deepStrictEqual(of("copilot_b"), []);
    assert.deepStrictEqual(of("fx"), ["slack"]);
    assert.deepStrictEqual(of("fx_b"), []);
    assert.deepStrictEqual(of("opencode_a"), ["slack"]);
    assert.deepStrictEqual(of("opencode_b"), []);
    // A disabled instance runs no thread, so nothing is read for it.
    assert.strictEqual(of("codex"), undefined);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
