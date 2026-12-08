// @effect-diagnostics nodeBuiltinImport:off -- Resolves the packaged Chrome extension to its real on-disk path.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { BrowserContext, CDPSession } from "playwright-core";
import { leaseStagehandTab } from "./StagehandCdp.ts";

const info = { name: "t3-stagehand-preview", version: "1.0.0" } as const;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

export async function connectStagehandMcp(
  artifactRoot: string,
  context: BrowserContext,
  cdp: CDPSession,
  lifetime: AbortSignal,
  observing: boolean,
) {
  const require = NodeModule.createRequire(import.meta.url);
  const locate = (name: string) => {
    const manifest = NodeModule.findPackageJSON(name, import.meta.url);
    if (!manifest) throw new Error(`The ${name} package is unavailable.`);
    return NodePath.dirname(manifest);
  };
  // The single-executable CLI loads file-backed packages through createRequire.
  const sdkRoot = locate("@browserbasehq/stagehand");
  const sdk = require(
    NodePath.join(sdkRoot, "dist/index.mjs"),
  ) as typeof import("@browserbasehq/stagehand");
  const facade = require(
    NodePath.join(locate("stagehand-middleware"), "dist/index.mjs"),
  ) as typeof import("stagehand-middleware");
  const { Client } =
    require("@modelcontextprotocol/sdk/client/index.js") as typeof import("@modelcontextprotocol/sdk/client/index.js");
  const { Server } =
    require("@modelcontextprotocol/sdk/server/index.js") as typeof import("@modelcontextprotocol/sdk/server/index.js");
  const { InMemoryTransport } =
    require("@modelcontextprotocol/sdk/inMemory.js") as typeof import("@modelcontextprotocol/sdk/inMemory.js");
  const { CallToolRequestSchema, CallToolResultSchema } =
    require("@modelcontextprotocol/sdk/types.js") as typeof import("@modelcontextprotocol/sdk/types.js");
  const sdkExtension = await NodeFSP.realpath(NodePath.join(sdkRoot, "dist/extension"));
  const chromeExtension = process.versions.electron
    ? await NodeFSP.realpath(sdkExtension.replace(/\.asar([\\/])/g, ".asar.unpacked$1"))
    : sdkExtension;
  lifetime.throwIfAborted();
  const lease = await leaseStagehandTab(context, cdp, { sdkExtension, chromeExtension, observing });
  let ready = false;
  const revoke = () => {
    if (ready) lease.revoke();
    else void lease.close().catch(() => undefined);
  };
  lifetime.addEventListener("abort", revoke, { once: true });
  const client = new Client(info);
  const server = new Server(info, { capabilities: { tools: {} } });
  let browser: Awaited<ReturnType<typeof sdk.localBrowser.connect>> | undefined;
  let stagehand: Awaited<ReturnType<typeof sdk.Stagehand.create>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await Promise.allSettled([client.close(), server.close()]);
      try {
        try {
          await stagehand?.close();
        } finally {
          await browser?.disconnect();
        }
      } finally {
        lifetime.removeEventListener("abort", revoke);
        await lease.close();
      }
    })());
  try {
    lifetime.throwIfAborted();
    browser = await sdk.localBrowser.connect({
      cdpUrl: lease.url,
      extensionCdpUrl: lease.workerUrl,
    });
    stagehand = await sdk.Stagehand.create({ browser, logging: { level: "off" } });
    const scoped = browser.context;
    // The facade otherwise follows Chrome's focused page and may create a replacement.
    scoped.activePage = async () => {
      const page = (await scoped.pages()).find((candidate) => candidate.pageId === lease.targetId);
      if (!page) throw new Error("The Stagehand preview tab is gone.");
      return page;
    };
    const tools = new facade.StagehandFacadeTools(stagehand, {
      keeperPage: false,
      artifactRoot,
      onCloseRequested: async () => {
        throw new Error("Use browser_run close:true to close the T3 tab.");
      },
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        switch (params.name) {
          case "run":
            if (typeof params.arguments?.["code"] === "string") {
              return text(JSON.stringify((await tools.run(params.arguments["code"])) ?? null));
            }
            return text(
              JSON.stringify(
                await tools.runActions(
                  facade.RefActionSchema.array().parse(params.arguments?.["actions"]),
                ),
              ),
            );
          case "snapshot":
            return text(
              await tools.snapshot({
                includeIframes: params.arguments?.["includeIframes"] !== false,
              }),
            );
          case "screenshot": {
            const image = await tools.screenshot({
              type: "png",
              fullPage: params.arguments?.["fullPage"] === true,
            });
            return { content: [{ type: "image", ...image }] };
          }
          default:
            throw new Error("Unknown Stagehand facade tool.");
        }
      } catch (error) {
        return { ...text(message(error)), isError: true };
      }
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    lifetime.throwIfAborted();
    ready = true;
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  return {
    close,
    duringRun: lease.duringRun,
    call: async (
      name: "run" | "snapshot" | "screenshot",
      args: Record<string, unknown>,
      signal: AbortSignal,
    ) => {
      const result = CallToolResultSchema.parse(
        await client.callTool({ name, arguments: args }, CallToolResultSchema, {
          signal,
          timeout: 60_000,
        }),
      );
      const item = result.content[0];
      if (result.isError) throw new Error(item?.type === "text" ? item.text : "Stagehand failed.");
      if (item?.type !== "text" && item?.type !== "image") {
        throw new Error("Stagehand returned an unexpected result.");
      }
      return item;
    },
  };
}
