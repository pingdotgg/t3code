#!/usr/bin/env node
/// <reference lib="dom" />
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { PipelineFeishuTicket } from "@t3tools/contracts/pipelineFeishu";
import { FEISHU_RELAY_HEALTH_PATH } from "@t3tools/contracts/pipelineFeishuProtocol";
import { Crystal, ScratchItem, type CrystalChecklist } from "@t3tools/contracts/pipelineKnowledge";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import { formatReferenceToken, formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes the native HTTP factory
import * as NodeHttp from "node:http";
import { chromium, type APIRequestContext, type Page } from "playwright-core";
import sharp from "sharp";

import { startFeishuRelay } from "../apps/feishu-relay/src/relay.ts";
import { ensureFeishuRelayBundle, startLocalFeishuRelay } from "./build-feishu-relay-archive.ts";
import { run } from "./scenarios/shell.ts";

const branch = "feat/coupon-ledger";
const reviewTitle = `miniapp-client · ${branch}`;
const threadTitle = "Coupon ledger rollout";
const ledgerName = "优惠券账本";
const ledgerDefinition = "wechat-v3-ledger 统一处理小程序与后台优惠券核销与分账";
const refundSeed = "跨端退款幂等键";
const refundDefinition = "小程序和后台复用同一退款请求标识，确保每笔退款只记账一次。";
const secretKey = "WECHAT_PAY_MCH_KEY";
const secretUri = `bws://${secretKey}`;
const secretObjectUri = formatReferenceUri("bws", secretKey);
const secretNote = "Mini-program WeChat Pay v3 merchant certificate handle";
const keptTitle = "小程序与后台统一账本";
const question = "小程序优惠券结算走的是哪套 ledger 账本？需要小程序和后台一起改吗？";
const viewport = { width: 1440, height: 900 };
const deviceScaleFactor = 2;

class ShowcaseError extends Schema.TaggedError<ShowcaseError>()("ShowcaseError", {
  message: Schema.String,
}) {}

const browserStep = <A>(label: string, action: () => Promise<A>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) => new ShowcaseError({ message: `${label}: ${String(cause)}` }),
  });

const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeEnvironment = Schema.decodeUnknownSync(Schema.Struct({ environmentId: Schema.String }));
const decodeTicket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }));
const decodeCrystal = Schema.decodeUnknownSync(Crystal);
const decodeScratch = Schema.decodeUnknownSync(ScratchItem);
const decodeFeishuTickets = Schema.decodeUnknownSync(Schema.Array(PipelineFeishuTicket));
const decodeDrainedRelay = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(true),
    macConnected: Schema.Literal(true),
    queuedCount: Schema.Literal(0),
  }),
);
const decodeReplyContent = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const decodeRuntime = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String })),
);
const decodePairing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const checkout = (usesLedger: boolean) => `import { computeCouponDiscount } from "./coupon.js";

// 小程序优惠券结算迁移目标：与后台共用 wechat-v3-ledger 账本。
export function prepareOrder(total: number, coupon: number) {
  const channel = "mini-program";
  const currency = "CNY";
  const ledger = "${usesLedger ? "wechat-v3-ledger" : "miniapp-coupon-v2"}";
  const discount =
    computeCouponDiscount(total, ${usesLedger ? "coupon" : "0"});
  const payable = ${usesLedger ? "total - discount" : "total"};
  return { channel, currency, ledger, discount, payable };
}
`;
const coupon = (
  usesLedger: boolean,
) => `export function computeCouponDiscount(subtotal: number, couponCents: number) {
  const requested = Math.max(0, couponCents);
  return ${usesLedger ? "Math.min(subtotal, requested)" : "requested"};
}
`;
const checkoutTest = (usesLedger: boolean) => `import { prepareOrder } from "./checkout.js";

export function verifyCheckout() {
  const order = prepareOrder(1200, 500);
  return order.ledger === "${usesLedger ? "wechat-v3-ledger" : "miniapp-coupon-v2"}" && order.payable === ${usesLedger ? 700 : 1200};
}
`;

const makeWorkspace = Effect.fn("showcase.makeWorkspace")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = path.join(root, "miniapp-client");
  const backend = path.join(root, "backend-api");
  const worktree = path.join(root, "worktrees", "coupon-ledger");
  const git = (cwd: string, ...args: string[]) =>
    run("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd });
  const write = (cwd: string, name: string, data: string) =>
    fs.writeFileString(path.join(cwd, name), data);
  const clientFiles = Effect.fn("showcase.clientFiles")(function* (cwd: string, next: boolean) {
    yield* write(cwd, "src/checkout.ts", checkout(next));
    yield* write(cwd, "src/coupon.ts", coupon(next));
    yield* write(cwd, "src/checkout.test.ts", checkoutTest(next));
    yield* write(cwd, "app.json", `{\n  "couponLedger": ${next}\n}\n`);
  });
  const commit = (cwd: string, message: string) =>
    git(
      cwd,
      "-c",
      "user.name=Pipeline Showcase",
      "-c",
      "user.email=showcase@example.invalid",
      "commit",
      "--quiet",
      "-m",
      message,
    );

  for (const cwd of [client, backend]) {
    yield* fs.makeDirectory(path.join(cwd, "src"), { recursive: true });
    yield* git(cwd, "init", "--quiet", "--initial-branch=main");
  }
  yield* clientFiles(client, false);
  yield* git(client, "add", "--all");
  yield* commit(client, "Seed mini-program checkout");
  yield* git(client, "worktree", "add", "--quiet", "-b", branch, worktree);
  yield* clientFiles(worktree, true);

  yield* write(backend, "src/ledger.ts", 'export const checkoutLedger = "wechat-v3-ledger";\n');
  yield* write(
    backend,
    "src/verifyCoupon.ts",
    `import { checkoutLedger } from "./ledger.js";

export function verifyCouponLedger(ledger: string) {
  return ledger === checkoutLedger;
}
`,
  );
  yield* git(backend, "add", "--all");
  yield* commit(backend, "Verify the shared coupon ledger");
  return { client, backend, worktree };
});

const startPipeline = Effect.fn("showcase.startPipeline")(function* (
  repo: string,
  home: string,
  nonce: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnv = yield* HostProcess.Environment;
  const node = yield* HostProcess.ExecutablePath;
  const bin = path.join(repo, "apps/server/dist/bin.mjs");
  if (
    !(yield* fs.exists(bin)) ||
    !(yield* fs.exists(path.join(repo, "apps/server/dist/client/index.html")))
  ) {
    yield* run("vp", ["run", "--filter", "t3", "build"], { cwd: repo, echo: true });
  }

  const userdata = path.join(home, "userdata");
  const metadataShim = path.join(home, "bws");
  const relayShim = path.join(home, "bws-loopback");
  yield* fs.makeDirectory(userdata, { recursive: true });
  yield* fs.writeFileString(
    metadataShim,
    `#!/bin/sh
[ "$1 $2" = 'secret list' ] || exit 1
cat <<'JSON'
${yield* encodeJson([
  { id: "merchant-handle", key: secretKey, note: secretNote },
  {
    id: "relay-handle",
    key: "PIPELINE_RELAY_TOKEN",
    note: "Authenticated poll/reply bearer handle for cloud Feishu sentinel",
  },
  {
    id: "cos-handle",
    key: "COS_PUBLIC_ATTACHMENT_KEY",
    note: "Optional ADR-0004 public-read COS object uploader key",
  },
])}
JSON
`,
    { mode: 0o755 },
  );
  // The relay bridge authenticates with an in-memory fixture nonce from a separate provider.
  yield* fs.writeFileString(
    relayShim,
    `#!/bin/sh
[ "$1 $2" = 'secret list' ] || exit 1
printf '[{"key":"PIPELINE_RELAY_TOKEN","value":"%s"}]\\n' "\${PIPELINE_SHOWCASE_NONCE:?}"
`,
    { mode: 0o755 },
  );
  yield* fs.writeFileString(
    path.join(userdata, "settings.json"),
    yield* encodeJson({
      environmentName: "Showcase Mac",
      providerInstances: {
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [path.join(repo, "apps/server/scripts/dev-replay-agent.ts")],
          },
        },
      },
      secretProviders: {
        bws: {
          kind: "bws",
          label: "Bitwarden Secrets Manager (BWS)",
          config: { binaryPath: metadataShim },
        },
        "loopback-fixture": {
          kind: "bws",
          label: "Loopback fixture",
          config: { binaryPath: relayShim },
        },
      },
    }),
  );

  const env = {
    PATH: hostEnv.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    T3CODE_HOME: home,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_LAN: "false",
    PIPELINE_SHOWCASE_NONCE: nonce,
  };
  const net = yield* Net.NetService;
  const port = yield* net.reserveLoopbackPort();
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [bin, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", home],
      {
        cwd: home,
        env,
        extendEnv: false,
        stdout: "ignore",
        stderr: "inherit",
        forceKillAfter: "5 seconds",
      },
    ),
  );
  const { origin } = yield* fs.readFileString(path.join(userdata, "server-runtime.json")).pipe(
    Effect.retry({
      schedule: Schedule.spaced("100 millis"),
      while: (error) => error.reason._tag === "NotFound",
    }),
    Effect.flatMap(decodeRuntime),
    Effect.timeout("30 seconds"),
    Effect.raceFirst(
      child.exitCode.pipe(
        Effect.flatMap(
          (code) =>
            new ShowcaseError({ message: `Pipeline exited with ${code} before listening.` }),
        ),
      ),
    ),
  );
  const pairing = yield* run(
    node,
    [bin, "auth", "pairing", "create", "--json", "--base-dir", home],
    { cwd: home, env },
  );
  const { credential } = yield* decodePairing(pairing.stdout);
  return { origin, credential };
});

async function request(api: APIRequestContext, path: string, method = "GET", data?: unknown) {
  const response = await api.fetch(path, {
    method,
    ...(data === undefined ? {} : { data }),
    timeout: 10_000,
  });
  if (!response.ok()) throw new Error(`${method} ${path} returned HTTP ${response.status()}`);
  return response;
}

const openThread = Effect.fn("showcase.openThread")(
  function* (
    api: APIRequestContext,
    origin: string,
    workspace: Effect.Success<ReturnType<typeof makeWorkspace>>,
  ) {
    const projectId = ProjectId.make(yield* uuid);
    const create = {
      type: "project.create",
      commandId: CommandId.make(yield* uuid),
      projectId,
      title: "miniapp-client",
      workspaceRoot: workspace.client,
      trackedFolders: [{ path: workspace.backend, name: "backend-api" }],
    } as const;
    const { environmentId, ticket } = yield* browserStep(
      "Seed project and authorize thread RPC",
      async () => {
        await request(api, "/api/projects/mutate", "POST", create);
        const publicInfo = await request(api, "/.well-known/t3/environment");
        const issued = await request(api, "/api/auth/websocket-ticket", "POST");
        return {
          ...decodeEnvironment(await publicInfo.json()),
          ...decodeTicket(await issued.json()),
        };
      },
    );
    const url = new URL("/ws", origin);
    url.protocol = "ws:";
    url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
    url.searchParams.set("wsTicket", ticket);
    const socket = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(url.href).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
        ),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(socket));
    const { threadId } = yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(yield* uuid),
      projectId,
      title: threadTitle,
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: { type: "existing_worktree", worktreePath: workspace.worktree },
    });
    return { projectId, threadId, environmentId };
  },
  Effect.scoped,
  Effect.timeout("30 seconds"),
);

async function seedKnowledge(api: APIRequestContext, threadId: string) {
  const act = (data: unknown) => request(api, "/api/pipeline/crystal/actions", "POST", data);
  const plant = async (name: string) => {
    const { id } = decodeId(await (await act({ action: "createSeed", name, threadId })).json());
    await act({ action: "setType", id, type: "concept" });
    return id;
  };
  const id = await plant(ledgerName);
  const field = (value: string, sources = [secretObjectUri]) => ({ value, sources });
  const checklist = {
    definition: field(ledgerDefinition),
    includes: field("小程序结算、后台核销、核销流水与分账。"),
    excludes: field("退款幂等键由跨端退款流程单独维护。"),
    examples: field("用户提交订单后，后台使用相同的账本标识核对优惠券。"),
    source: field(`商户证书句柄由 ${formatReferenceToken(secretKey, secretObjectUri)} 提供。`),
  } satisfies CrystalChecklist;
  const formal = decodeCrystal(
    await (await request(api, `/api/pipeline/crystal/${id}/confirm`, "POST", { checklist })).json(),
  );
  if (formal.stage !== "formal") throw new Error("The ledger Crystal was not confirmed");
  const formalUri = formatReferenceUri("crystal", id);
  const seedId = await plant(refundSeed);
  await act({
    action: "saveChecklist",
    id: seedId,
    checklist: {
      definition: field(refundDefinition, [formalUri]),
      includes: field("重复回调、断线重试和后台补偿。", [formalUri]),
    } satisfies CrystalChecklist,
  });
  const kept = decodeScratch(
    await (
      await request(api, "/api/pipeline/references/scratch", "POST", {
        threadId,
        label: keptTitle,
        content: `发布核对记录。小程序提交订单后会写入核销流水，后台按同一结算标识核对订单。两端都完成优惠券回归后，再用同一笔测试订单验证金额、核销状态和分账记录。灰度阶段优先检查重复回调和撤销路径。上线前请对照 ${formatReferenceToken(ledgerName, formalUri)}，核对优惠券核销、分账和撤销流水，重跑两个仓库的回归用例。遇到金额不一致时记下订单号、核销流水号和重试次数，确认两边日志记录的账本标识一致。复测确认无误后，再逐步扩大灰度范围，并把两端的验证结果记录在同一个工单里。`,
      })
    ).json(),
  );
  await request(api, `/api/pipeline/references/scratch/${kept.id}/promote`, "POST", {
    target: "snippet",
    threadId,
  });
  return { formalUri };
}

const startShowcaseRelay = Effect.fn("showcase.startFeishuRelay")(function* (
  work: string,
  token: string,
) {
  const path = yield* Path.Path;
  const bin = yield* ensureFeishuRelayBundle();
  const offlineReplies: string[] = [];
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(work);
  const queued = yield* Effect.gen(function* () {
    const relay = yield* Effect.acquireDisposable(
      Effect.promise(() =>
        startFeishuRelay({
          host: "127.0.0.1",
          port: 0,
          databasePath: path.join(work, "relay.sqlite"),
          token,
          botOpenId: "ou_pipeline_bot",
          allowedChatIds: ["oc_pipeline_product"],
          transport: {
            reply: ({ text }) => {
              offlineReplies.push(text);
              return Promise.resolve();
            },
            notify: () => Promise.resolve(),
          },
        }),
      ),
    );
    const content = yield* encodeJson({ text: `@_user_1 ${question}` });
    yield* Effect.promise(() =>
      relay.receive({
        sender: { sender_type: "user", sender_id: { open_id: "ou_product_manager" } },
        message: {
          message_id: "om_pipeline_coupon_ledger",
          chat_id: "oc_pipeline_product",
          chat_type: "group",
          message_type: "text",
          content,
          mentions: [{ key: "@_user_1", id: { open_id: "ou_pipeline_bot" } }],
        },
      }),
    );
    return offlineReplies[0]?.match(/#(fsh_[a-f0-9]{32})/)?.[1];
  }).pipe(Effect.scoped);
  if (!queued)
    return yield* new ShowcaseError({ message: "Offline intake did not acknowledge a ticket." });

  const received: string[] = [];
  const routes = Layer.mergeAll(
    HttpRouter.add(
      "POST",
      "/open-apis/auth/v3/tenant_access_token/internal",
      HttpServerResponse.jsonUnsafe({
        code: 0,
        tenant_access_token: "fixture-tenant",
        expire: 7200,
      }),
    ),
    HttpRouter.add(
      "POST",
      "/callback/ws/endpoint",
      HttpServerResponse.jsonUnsafe({
        code: 1,
        data: {},
        msg: "Local fixture has no Feishu socket",
      }),
    ),
    HttpRouter.add(
      "POST",
      "/open-apis/im/v1/messages/om_pipeline_coupon_ledger/reply",
      Effect.gen(function* () {
        const body = yield* HttpServerRequest.schemaBodyJson(
          Schema.Struct({ content: Schema.String }),
        );
        const content = yield* decodeReplyContent(body.content);
        received.push(content.text);
        return HttpServerResponse.jsonUnsafe({ code: 0, data: { message_id: "om_fixture_reply" } });
      }),
    ),
  );
  const server = yield* Layer.build(
    HttpRouter.serve(routes, { disableLogger: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
    ),
  );
  const { address } = Context.get(server, HttpServer.HttpServer);
  if (address._tag === "UnixPathAddress")
    return yield* new ShowcaseError({ message: "Feishu fixture has no TCP address." });
  // Reopen the real queue with the packaged relay and send its outbound reply to the local Feishu fixture.
  const origin = yield* startLocalFeishuRelay({
    bin,
    cwd: work,
    token,
    upstreamOrigin: `http://127.0.0.1:${address.port}`,
  });
  return { origin, queued, received };
});

async function addPanel(page: Page, label: string) {
  const open = page.getByRole("button", { name: "Add panel surface" });
  if (!(await open.isVisible()))
    await page.getByRole("button", { name: "Toggle right panel" }).click();
  await open.click();
  await page.getByRole("menuitem", { name: new RegExp(`^${label}(?: |$)`) }).click();
}

const capture = Effect.fn("showcase.capture")(function* (outputDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const scratch = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "pipeline-showcase-" }),
  );
  const output = path.resolve(repo, outputDir);
  const workspace = yield* makeWorkspace(scratch);
  const token = yield* uuid;
  const server = yield* startPipeline(repo, path.join(scratch, "t3"), token);
  const browser = yield* Effect.acquireRelease(
    browserStep("Launch Chromium", () => chromium.launch()),
    (value) => Effect.promise(() => value.close()),
  );
  const context = yield* browserStep("Create isolated Retina browser", () =>
    browser.newContext({
      baseURL: server.origin,
      viewport,
      deviceScaleFactor,
      locale: "en-US",
      timezoneId: "Asia/Shanghai",
      colorScheme: "light",
      reducedMotion: "reduce",
    }),
  );
  const api = context.request;
  yield* browserStep("Pair browser", () =>
    request(api, "/api/auth/browser-session", "POST", { credential: server.credential }),
  );
  const thread = yield* openThread(api, server.origin, workspace);
  const page = yield* browserStep("Open real Pipeline thread", async () => {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === server.origin ? route.continue() : route.abort(),
    );
    const tab = await context.newPage();
    tab.setDefaultTimeout(20_000);
    await tab.goto(`/${thread.environmentId}/${thread.threadId}`);
    return tab;
  });

  const written: string[] = [];
  const save = async (file: string) => {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const screenshot = await page.screenshot({
      animations: "disabled",
      scale: "device",
      // The decorative background texture dominates PNG size at 2x.
      style: ":root { --surface-grain: none !important; }",
    });
    const metadata = await sharp(screenshot).metadata();
    if (
      metadata.width !== viewport.width * deviceScaleFactor ||
      metadata.height !== viewport.height * deviceScaleFactor
    ) {
      throw new Error(`Unexpected Retina dimensions for ${file}`);
    }
    const destination = path.join(scratch, file);
    const bytes = await sharp(screenshot)
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toBuffer();
    if (!bytes.length || bytes.length > 500_000)
      throw new Error(`Unexpected PNG size for ${file}: ${bytes.length}`);
    written.push(file);
    return { destination, bytes };
  };
  const shot = (name: string) =>
    browserStep(name, () => save(name)).pipe(
      Effect.flatMap(({ destination, bytes }) => fs.writeFile(destination, bytes)),
      Effect.tap(() => Effect.log(`Captured ${name}`)),
    );

  const editor = page.getByTestId("composer-editor");
  const details = page.getByRole("button", { name: "Toggle thread details panel" });
  yield* browserStep("Verify workspace and branch changes", async () => {
    await page.getByRole("link", { name: "Pipeline home", exact: true }).waitFor();
    await editor.waitFor();
    await page.getByText("Multi turn", { exact: true }).waitFor();
    if ((await details.getAttribute("aria-pressed")) !== "true") await details.click();
    await page.getByText("miniapp-client", { exact: true }).first().waitFor();
    await page.getByText(branch, { exact: true }).last().waitFor();
    await page
      .getByLabel(/\d+ additions, \d+ deletions/)
      .first()
      .waitFor();
    if ((await editor.innerText()).trim()) throw new Error("The workspace composer must be empty");
  });
  yield* shot("01-pipeline-workspace.png");

  const keyDialog = page.getByRole("dialog", { name: "Add a secret" });
  yield* browserStep("Resolve the Bitwarden key through its metadata picker", async () => {
    await details.click();
    await page.getByRole("button", { name: /^Attach(?: files or a secret)?$/ }).click();
    await page.getByRole("menuitem", { name: "Secret…" }).click();
    await keyDialog.waitFor();
    const source = keyDialog.getByRole("combobox", { name: "Value" });
    const search = keyDialog.getByRole("textbox", { name: "Bitwarden key" });
    if (!(await search.isVisible())) {
      await source.click();
      await page.getByRole("option", { name: "Bitwarden Secrets Manager (BWS)" }).click();
    }
    await search.fill(secretKey);
    await keyDialog.getByText(secretNote, { exact: true }).waitFor();
    await keyDialog.getByRole("button", { name: new RegExp(secretNote) }).click();
    await keyDialog.getByText(secretUri, { exact: true }).waitFor();
  });
  yield* shot("02-bws-secret-picker.png");

  const knowledge = page.getByRole("region", { name: "Knowledge" });
  const view = (name: string) => knowledge.getByRole("button", { name, exact: true });
  yield* browserStep("Create, confirm, and link real knowledge", async () => {
    await keyDialog.getByRole("button", { name: "Add to message", exact: true }).click();
    return seedKnowledge(api, thread.threadId);
  });
  yield* browserStep("Verify the seed slot and Formal Crystal", async () => {
    await addPanel(page, "Knowledge");
    await knowledge.getByRole("button", { name: refundSeed, exact: true }).click();
    await knowledge.getByText("Crystal", { exact: true }).first().waitFor();
    const definition = knowledge
      .locator("section,div")
      .filter({ hasText: /^Definition/ })
      .getByRole("textbox")
      .first();
    if ((await definition.inputValue()) !== refundDefinition)
      throw new Error("Unexpected seed definition");
    await knowledge.getByRole("heading", { name: "Formal crystals" }).waitFor();
    await knowledge.getByRole("button", { name: ledgerName, exact: true }).waitFor();
    await knowledge.getByText(ledgerDefinition, { exact: true }).waitFor();
  });
  yield* shot("03-crystal-formal.png");

  yield* browserStep(
    "Verify connected graph, highlighted backlink, and Bitwarden outlink",
    async () => {
      await knowledge.getByRole("button", { name: `View links for ${ledgerName}` }).click();
      const graph = knowledge.getByRole("group", { name: "Reference neighborhood" });
      for (const title of [ledgerName, secretKey, keptTitle]) {
        await graph.getByRole("button", { name: title, exact: true }).waitFor();
      }
      if ((await graph.locator("path,line").count()) < 2)
        throw new Error("The reference graph is missing edges");
      await knowledge.getByRole("heading", { name: "Backlinks" }).waitFor();
      const excerpt = knowledge
        .locator("article p")
        .filter({ has: page.locator("mark", { hasText: ledgerName }) });
      await excerpt.filter({ hasText: /^….*上线前请对照.*核对优惠券核销.*…$/ }).waitFor();
      await knowledge.getByRole("heading", { name: "Outlinks" }).waitFor();
      await knowledge.getByRole("button", { name: secretKey, exact: true }).last().waitFor();
    },
  );
  yield* shot("04-reference-graph-backlinks.png");

  yield* browserStep("Capture temporary scratch and open Crystal autocomplete", async () => {
    await view("Scratch tray").click();
    await knowledge
      .getByRole("textbox", { name: "Scratch content" })
      .fill("退款回调需要复用原订单的 ledger 标识；回归后再决定是否固化为结晶。 ");
    await knowledge.getByRole("button", { name: "Capture", exact: true }).click();
    await knowledge.getByText("Kept", { exact: true }).waitFor();
    await knowledge.getByText("30m", { exact: true }).first().waitFor();
    await editor.getByText(secretKey, { exact: true }).waitFor();
    await editor.press("End");
    await editor.pressSequentially(" @crystal:");
    await page.getByRole("option", { name: new RegExp(ledgerName) }).waitFor();
  });
  yield* shot("05-scratch-30m-tray.png");

  yield* browserStep("Review the Git worktree and quote its focused diff", async () => {
    await editor.press("Escape");
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    await addPanel(page, "Reading Path");
    const reading = page.getByRole("region", { name: "Reading Path" });
    await reading.getByLabel("Reading target").click();
    await page.getByRole("option", { name: /backend-api/ }).waitFor();
    await page.getByRole("option", { name: new RegExp(branch) }).click();
    await reading.getByText(reviewTitle, { exact: true }).last().waitFor();
    const tree = reading.getByRole("navigation", { name: "Reading slices and outside changes" });
    await tree
      .getByRole("button", { name: /checkout\.ts#prepareOrder/ })
      .first()
      .click();
    await tree
      .getByRole("button", { name: /coupon\.ts#computeCouponDiscount/ })
      .first()
      .waitFor();
    await tree
      .getByRole("button", { name: /checkout\.test\.ts#verifyCheckout/ })
      .first()
      .waitFor();
    await tree.getByText("Linked tests", { exact: true }).first().waitFor();
    await tree.getByRole("heading", { name: "Outside changes" }).waitFor();
    await tree.getByRole("button", { name: /app\.json/ }).waitFor();
    await reading.getByRole("button", { name: "Mark file read", exact: true }).click();
    await reading.getByText("Read 1 / 4 files", { exact: true }).waitFor();
    const diff = reading.getByRole("region", { name: "Unified diff" });
    await diff.getByText(/miniapp-coupon-v2/).waitFor();
    await diff.getByText(/wechat-v3-ledger/).waitFor();
    await diff.locator("code span[style*='color']").first().waitFor();
    await reading.getByRole("button", { name: "Quote to composer" }).click();
    await editor.getByText("src/checkout.ts", { exact: false }).waitFor();
  });
  yield* shot("06-reading-path-review.png");

  const relay = yield* startShowcaseRelay(path.join(scratch, "relay"), token);
  yield* browserStep("Connect the Mac and drain the offline Feishu ticket", async () => {
    await request(api, "/api/pipeline/feishu/config", "PUT", {
      relayUrl: relay.origin,
      relayToken: { provider: "loopback-fixture", reference: "bws://PIPELINE_RELAY_TOKEN" },
      projectId: thread.projectId,
      autoReadOnlyReply: true,
      replyInThread: true,
      notifyOnNeedsYou: false,
    });
    await page
      .locator("[data-right-panel-tabbar]")
      .getByRole("button", { name: "Knowledge", exact: true })
      .click();
    await view("Feishu intake").click();
    await knowledge.getByText("Relay connected · Mac online", { exact: true }).waitFor();
    await knowledge.getByText("0 queued at relay", { exact: true }).waitFor();
    const shortQueued = relay.queued.replace(/^(fsh_[a-f0-9]{6})[a-f0-9]{26}$/i, "$1");
    const ticket = knowledge.locator("article").filter({ hasText: `#${shortQueued}` });
    await ticket.getByText("Answered", { exact: true }).waitFor();
    await ticket.getByText(question, { exact: true }).waitFor();
    await ticket.getByText("Read-only reply", { exact: true }).waitFor();
    await ticket.getByRole("button", { name: "Start multi-repo thread" }).waitFor();
    const saved = decodeFeishuTickets(
      await (await request(api, "/api/pipeline/feishu/tickets")).json(),
    ).find(({ id }) => id === relay.queued);
    if (
      !saved?.replyText?.includes(ledgerName) ||
      !saved.replyText.includes("miniapp-client/src/") ||
      !saved.replyText.includes("wechat-v3-ledger")
    ) {
      throw new Error("The Feishu reply did not cite the Formal Crystal and repository source");
    }
    const health = await api.get(`${relay.origin}${FEISHU_RELAY_HEALTH_PATH}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!health.ok() || !relay.received.includes(saved.replyText)) {
      throw new Error("The packaged relay did not deliver the sandbox reply to Feishu");
    }
    decodeDrainedRelay(await health.json());
  });
  yield* shot("07-feishu-relay-intake.png");

  yield* fs.makeDirectory(output, { recursive: true });
  for (const file of written) yield* fs.copyFile(path.join(scratch, file), path.join(output, file));
  yield* Effect.log(`Wrote ${written.length} verified Retina screenshots in ${output}`);
});

const command = Command.make(
  "capture-pipeline-showcase",
  {
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("docs/screenshots")),
  },
  ({ outputDir }) => capture(outputDir).pipe(Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Net.layer)),
    NodeRuntime.runMain,
  );
}
