#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { FEISHU_RELAY_HEALTH_PATH } from "@t3tools/contracts/pipelineFeishuProtocol";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { run } from "./scenarios/shell.ts";

class RelayArchiveError extends Schema.TaggedError<RelayArchiveError>()("RelayArchiveError", {
  message: Schema.String,
}) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

export const ensureFeishuRelayBundle = Effect.fn("ensureFeishuRelayBundle")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const bin = path.join(root, "apps/feishu-relay/dist/bin.mjs");
  if (!(yield* fs.exists(bin))) {
    yield* run("vp", ["run", "--filter", "@t3tools/feishu-relay", "build"], {
      cwd: root,
      echo: true,
    });
  }
  return bin;
});

export const startLocalFeishuRelay = Effect.fn("startLocalFeishuRelay")(function* (input: {
  readonly bin: string;
  readonly cwd: string;
  readonly token: string;
  readonly upstreamOrigin: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(yield* HostProcess.ExecutablePath, [input.bin], {
      cwd: input.cwd,
      env: {
        PORT: "0",
        PIPELINE_RELAY_DB_PATH: "relay.sqlite",
        PIPELINE_RELAY_TOKEN: input.token,
        FEISHU_APP_ID: "cli_pipeline_fixture",
        FEISHU_APP_SECRET: "fixture-placeholder",
        FEISHU_BOT_OPEN_ID: "ou_pipeline_bot",
        FEISHU_ALLOWED_CHAT_IDS: "oc_pipeline_product",
        FEISHU_API_ORIGIN: input.upstreamOrigin,
      },
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    }),
  );
  const listening = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => /^Feishu relay listening (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1]),
    Stream.filter((value): value is string => value !== undefined),
    Stream.runHead,
    Effect.timeout("15 seconds"),
  );
  if (Option.isNone(listening)) {
    return yield* new RelayArchiveError({ message: "Feishu relay exited before listening." });
  }
  const origin = listening.value;
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .get(`${origin}${FEISHU_RELAY_HEALTH_PATH}`, {
      headers: { authorization: `Bearer ${input.token}` },
    })
    .pipe(Effect.timeout("5 seconds"));
  if (response.status !== 200) {
    return yield* new RelayArchiveError({
      message: `Feishu relay health returned HTTP ${response.status}.`,
    });
  }
  return origin;
}, Effect.provide(FetchHttpClient.layer));

const quickstart = `# Pipeline Feishu Cloud Sentinel · 飞书云端薄哨兵

Use Node.js 24 or newer. Enable the bot and subscribe to \`im.message.receive_v1\` over a Feishu long connection.
使用 Node.js 24 或更新版本。在飞书启用机器人并通过长连接订阅 \`im.message.receive_v1\`。

Inject configuration through your service manager or secret store. 通过服务管理器或密钥库注入配置。

| Environment variable | Configuration / 配置 |
| --- | --- |
| \`PIPELINE_RELAY_TOKEN\` | Required. Store the same token in the Mac's Bitwarden Secrets Manager. 必填，Mac 端从 Bitwarden 读取同一令牌。 |
| \`FEISHU_APP_ID\`, \`FEISHU_APP_SECRET\`, \`FEISHU_BOT_OPEN_ID\` | Required Feishu bot credentials and identity. 必填，飞书应用凭据和机器人身份。 |
| \`FEISHU_ALLOWED_CHAT_IDS\` | Comma-separated group IDs accepted by the bot. 允许接收的群 ID，以逗号分隔。 |
| \`FEISHU_VERIFICATION_TOKEN\` / \`FEISHU_ENCRYPT_KEY\` | Optional event credentials. A standard long connection uses app credentials. 可选的事件校验令牌和加密密钥，标准长连接使用应用凭据。 |
| \`PORT\` | Default \`8787\`. \`FEISHU_RELAY_PORT\` takes precedence. 默认端口 8787，可用旧变量覆盖。 |
| \`PIPELINE_RELAY_DB_PATH\` | Set a persistent SQLite path. \`FEISHU_RELAY_DB\` takes precedence. 设置持久化 SQLite 路径，可用旧变量覆盖。 |

\`\`\`sh
node ./bin.mjs
\`\`\`

Put the relay behind an HTTPS proxy with WebSocket upgrades and configure that origin in Pipeline's Feishu intake settings.
为哨兵配置支持 WebSocket 的 HTTPS 反向代理，再把地址填到 Pipeline 的飞书工单设置。
`;

const buildArchive = Effect.fn("buildFeishuRelayArchive")(function* (
  version: string,
  outputDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = yield* ensureFeishuRelayBundle();
  const stage = yield* fs.makeTempDirectoryScoped({ prefix: "pipeline-feishu-stage-" });
  const extracted = yield* fs.makeTempDirectoryScoped({ prefix: "pipeline-feishu-smoke-" });
  const stem = `pipeline-feishu-relay-${version}`;
  const content = path.join(stage, stem);
  const archive = path.join(stage, `${stem}.tar.gz`);
  yield* fs.makeDirectory(content);
  yield* fs.copyFile(bin, path.join(content, "bin.mjs"));
  yield* fs.chmod(path.join(content, "bin.mjs"), 0o755);
  yield* fs.writeFileString(path.join(content, "README.md"), quickstart);
  yield* fs.writeFileString(
    path.join(content, "package.json"),
    (yield* encodeJson({
      name: "@t3tools/feishu-relay",
      version,
      type: "module",
      bin: { "pipeline-feishu-relay": "./bin.mjs" },
      scripts: { start: "node ./bin.mjs" },
    })) + "\n",
  );
  yield* run("tar", ["-czf", archive, "-C", stage, stem]);
  yield* run("tar", ["-xzf", archive, "-C", extracted]);
  yield* startLocalFeishuRelay({
    bin: "./bin.mjs",
    cwd: path.join(extracted, stem),
    token: "local-smoke-fixture",
    upstreamOrigin: "http://127.0.0.1:1",
  }).pipe(Effect.scoped);
  yield* fs.makeDirectory(outputDir, { recursive: true });
  const output = path.resolve(outputDir, `${stem}.tar.gz`);
  yield* fs.copyFile(archive, output);
  yield* Effect.log(`Extracted relay passed its HTTP health check. Wrote ${output}`);
});

const releaseVersion = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/),
);
const command = Command.make(
  "build-feishu-relay-archive",
  {
    version: Flag.String("version").pipe(Flag.withSchema(releaseVersion)),
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("release-feishu")),
  },
  ({ version, outputDir }) => buildArchive(version, outputDir).pipe(Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
