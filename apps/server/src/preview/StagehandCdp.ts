// oxlint-disable effecttsgo/node-builtin-import -- Adapts the managed Chrome pipe to the Stagehand WebSocket protocol.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { BrowserContext, CDPSession } from "playwright-core";
import { WebSocket, WebSocketServer } from "ws";

interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

type CdpParams = Record<string, unknown>;
interface ChromeSession {
  send(method: string, params?: CdpParams): Promise<unknown>;
  createChildSession(
    id: string,
    listener: (method: string, params: CdpParams) => void,
  ): ChromeSession;
  dispose(): void;
}

const deny = () => new Error("This CDP command is outside the Stagehand tab lease.");
const asTargetList = (result: unknown) => (result as { targetInfos: TargetInfo[] }).targetInfos;
const readTarget = (result: unknown) => (result as { targetInfo: TargetInfo }).targetInfo;

// Playwright 1.64 keeps Chrome's browser socket private on its existing pipe. Reuse that
// transport so no browser-wide HTTP debugger becomes reachable, even on loopback.
function browserPipe(context: BrowserContext) {
  const client = context as unknown as {
    _connection: { toImpl(client: BrowserContext): unknown };
  };
  const impl = client._connection.toImpl(context) as {
    _browser?: { _session?: ChromeSession };
  };
  if (!impl._browser?._session) throw new Error("The Stagehand Chrome pipe is unavailable.");
  return impl._browser._session;
}

export async function leaseStagehandTab(
  context: BrowserContext,
  pageSession: CDPSession,
  {
    sdkExtension,
    chromeExtension,
    observing = false,
    signal,
  }: {
    sdkExtension: string;
    chromeExtension: string;
    observing?: boolean;
    signal: AbortSignal;
  },
) {
  signal.throwIfAborted();
  const { targetInfo } = await pageSession.send("Target.getTargetInfo");
  signal.throwIfAborted();
  const pipe = browserPipe(context);
  const { sessionId: browserSessionId } = (await pipe.send("Target.attachToBrowserTarget")) as {
    sessionId: string;
  };
  if (signal.aborted) {
    void pipe
      .send("Target.detachFromTarget", { sessionId: browserSessionId })
      .catch(() => undefined);
    signal.throwIfAborted();
  }
  const root = pipe.createChildSession(browserSessionId, () => {});
  const targetId = targetInfo.targetId;
  let extensionId: string | undefined;
  const extensionOrigin = () =>
    extensionId === undefined ? undefined : `chrome-extension://${extensionId}`;
  const token = `/${NodeCrypto.randomUUID()}`;
  let closing: Promise<void> | undefined;
  const server = NodeHttp.createServer((_, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const cleanups = new Set<() => Promise<void>>();
  const pageConnections = new Set<() => Promise<void>>();
  let revoked = false;
  let dialog: AbortSignal | undefined;
  const watchdogs = new Set<string>();
  const discover = new Set<(targetId: string) => void>();
  const watchdogUrl = "about:blank#stagehand-client-connection";
  const closeTemporary = (id: string) => {
    if (watchdogs.delete(id)) for (const destroyed of discover) destroyed(id);
    return root.send("Target.closeTarget", { targetId: id });
  };

  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    const worker =
      origin !== undefined && request.url === `${token}/page` && origin === extensionOrigin();
    const sdk = request.url === token && origin === undefined;
    if (closing || (worker && revoked) || (!worker && !sdk)) return socket.destroy();
    sockets.handleUpgrade(request, socket, head, (websocket) => {
      const children = new Map<string, ChromeSession>();
      const attachments = new Set<string>();
      const temporary = new Set<string>();
      let closed = false;
      let pageAttachment: Promise<unknown> | undefined;
      const send = (message: object) => {
        if (websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify(message));
      };
      const event = (method: string, params: CdpParams, sessionId?: string) => {
        if (method === "Target.attachedToTarget") {
          const id = params["sessionId"] as string;
          const info = params["targetInfo"] as TargetInfo;
          if (info.type !== "iframe" && info.type !== "worker") return;
          const parent = sessionId === undefined ? undefined : children.get(sessionId);
          if (!parent) return;
          listen(id, parent);
        }
        if (method === "Target.detachedFromTarget") {
          const id = params["sessionId"] as string;
          children.get(id)?.dispose();
          children.delete(id);
        }
        send({ method, params, sessionId });
      };
      const listen = (sessionId: string, parent: ChromeSession) => {
        const child = parent.createChildSession(sessionId, (method, params) =>
          event(method, params, sessionId),
        );
        children.set(sessionId, child);
      };
      const attach = async (info: TargetInfo) => {
        const { sessionId } = (await root.send("Target.attachToTarget", {
          targetId: info.targetId,
          flatten: true,
        })) as { sessionId: string };
        if (closed) {
          await root.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
          throw deny();
        }
        listen(sessionId, root);
        attachments.add(sessionId);
        send({
          method: "Target.attachedToTarget",
          params: { sessionId, targetInfo: { ...info, attached: true }, waitingForDebugger: false },
        });
        return { sessionId };
      };
      const destroyed = (id: string) =>
        send({
          method: "Target.targetDestroyed",
          params: { targetId: id },
        });
      const cleanup = async () => {
        if (closed) return;
        closed = true;
        cleanups.delete(cleanup);
        pageConnections.delete(cleanup);
        discover.delete(destroyed);
        websocket.terminate();
        for (const child of children.values()) child.dispose();
        await Promise.allSettled([
          ...[...attachments].map((sessionId) =>
            root.send("Target.detachFromTarget", { sessionId }),
          ),
          ...[...temporary].map(closeTemporary),
        ]);
      };
      cleanups.add(cleanup);
      if (worker) pageConnections.add(cleanup);
      websocket.on("close", () => void cleanup());
      websocket.on("error", () => void cleanup());

      const allowed = (info: TargetInfo) =>
        (worker && info.targetId === targetId) ||
        (sdk &&
          info.type === "service_worker" &&
          extensionId !== undefined &&
          info.url === `${extensionOrigin()}/service-worker.js`) ||
        temporary.has(info.targetId);
      const target = async (id: unknown) => {
        if (typeof id !== "string") throw deny();
        const info = readTarget(await root.send("Target.getTargetInfo", { targetId: id }));
        if (!allowed(info)) throw deny();
        return info;
      };

      const dispatch = async (method: string, params: CdpParams, sessionId?: string) => {
        if (worker && revoked) throw deny();
        if (worker && dialog?.aborted) throw new Error("A browser dialog interrupted the run.");
        if (sessionId !== undefined) {
          const child = children.get(sessionId);
          if (!child) throw deny();
          if (sdk && !["Runtime.enable", "Runtime.evaluate", "Runtime.addBinding"].includes(method))
            throw deny();
          if (
            worker &&
            !/^(Page|Runtime|DOM|CSS|Input|Network|Emulation|Accessibility|Log|Debugger)\./.test(
              method,
            ) &&
            method !== "Target.setAutoAttach"
          )
            throw deny();
          // Stagehand requests focus even for reads. Leave the viewer's active tab alone.
          if (worker && observing && method === "Page.bringToFront") return {};
          if (
            worker &&
            observing &&
            /^(Input|Debugger)\.|^Page\.(navigate|navigateToHistoryEntry|reload|stopLoading)/.test(
              method,
            )
          )
            throw deny();
          return child.send(
            method,
            method === "Target.setAutoAttach"
              ? {
                  autoAttach: true,
                  waitForDebuggerOnStart: false,
                  flatten: true,
                  filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
                }
              : params,
          );
        }

        switch (method) {
          case "Target.getTargets":
            return {
              targetInfos: asTargetList(await root.send(method)).filter(
                (info) => allowed(info) || (worker && watchdogs.has(info.targetId)),
              ),
            };
          case "Target.getTargetInfo":
            return { targetInfo: await target(params["targetId"]) };
          case "Target.setDiscoverTargets":
            if (params["discover"] === true) discover.add(destroyed);
            else discover.delete(destroyed);
            return {};
          case "Target.setAutoAttach":
            if (!worker) throw deny();
            await (pageAttachment ??= target(targetId).then(attach));
            return {};
          case "Target.attachToTarget":
            return attach(await target(params["targetId"]));
          case "Target.detachFromTarget": {
            const id = params["sessionId"];
            if (typeof id !== "string" || !attachments.delete(id)) throw deny();
            children.get(id)?.dispose();
            children.delete(id);
            return root.send(method, params);
          }
          case "Browser.getVersion":
            return root.send(method);
          case "Target.createTarget": {
            const url = params["url"];
            if (
              !sdk ||
              !(
                (extensionId !== undefined &&
                  url === `${extensionOrigin()}/wake-service-worker.html`) ||
                (params["hidden"] === true && url === watchdogUrl)
              )
            )
              throw deny();
            const result = (await root.send(method, {
              url,
              hidden: params["hidden"] === true,
              background: true,
            })) as { targetId: string };
            if (closed) await root.send("Target.closeTarget", result).catch(() => undefined);
            else {
              temporary.add(result.targetId);
              if (url === watchdogUrl) watchdogs.add(result.targetId);
            }
            return result;
          }
          case "Target.closeTarget":
            if (typeof params["targetId"] !== "string" || !temporary.delete(params["targetId"]))
              throw deny();
            return closeTemporary(params["targetId"]);
          case "Extensions.getExtensions": {
            if (!sdk) throw deny();
            const { extensions } = (await root.send(method)) as {
              extensions: { id: string; path: string }[];
            };
            const matches = await Promise.all(
              extensions.map(
                async (extension) =>
                  (await NodeFSP.realpath(extension.path).catch(() => undefined)) ===
                  chromeExtension,
              ),
            );
            const installed = extensions.filter((_, index) => matches[index]);
            extensionId = installed[0]?.id;
            return { extensions: installed };
          }
          case "Extensions.loadUnpacked": {
            if (
              !sdk ||
              typeof params["path"] !== "string" ||
              (await NodeFSP.realpath(params["path"])) !== sdkExtension
            ) {
              throw deny();
            }
            const result = (await root.send(method, { path: chromeExtension })) as { id: string };
            extensionId = result.id;
            return result;
          }
          case "Browser.close":
            // The attached SDK may close its lease. T3 owns Chrome and every panel tab.
            if (!sdk) throw deny();
            return {};
          default:
            throw deny();
        }
      };

      websocket.on("message", (raw) => {
        let request: { id?: number; method?: string; params?: CdpParams; sessionId?: string };
        try {
          request = JSON.parse(raw.toString());
        } catch {
          return websocket.close(1003);
        }
        if (typeof request?.id !== "number" || typeof request.method !== "string")
          return websocket.close(1003);
        const { id, method, params = {}, sessionId } = request;
        void dispatch(method, params, sessionId).then(
          (result) => send({ id, result, sessionId }),
          (error: unknown) =>
            send({ id, error: { code: -32000, message: String(error) }, sessionId }),
        );
      });
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    sockets.close();
    root.dispose();
    await pipe
      .send("Target.detachFromTarget", { sessionId: browserSessionId })
      .catch(() => undefined);
    throw error;
  }
  const url = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}${token}`;
  return {
    targetId,
    url,
    workerUrl: `${url}/page`,
    duringRun: async <A>(dialogSignal: AbortSignal, run: () => Promise<A>): Promise<A> => {
      dialog = dialogSignal;
      try {
        return await run();
      } finally {
        dialog = undefined;
      }
    },
    revoke: () => {
      revoked = true;
      // The SDK still needs its worker connection to dispose the revoked Stagehand instance.
      void Promise.allSettled([...pageConnections].map((cleanup) => cleanup()));
    },
    close: () =>
      (closing ??= (async () => {
        server.close();
        const cleanupConnections = [...cleanups].map((cleanup) => cleanup());
        sockets.close();
        root.dispose();
        await Promise.allSettled([
          ...cleanupConnections,
          pipe.send("Target.detachFromTarget", { sessionId: browserSessionId }),
        ]);
      })()),
  };
}
