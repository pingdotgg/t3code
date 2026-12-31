// Electron allows one debugger per webContents; share the manager's attachment.

export interface CdpRelayTarget {
  readonly send: (
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    /** The extra session that sent it, such as a viewer's; the main connection has none. */
    owner?: string,
    /** Marks the frame-tree snapshot boundary before the host finishes the command. */
    received?: () => void,
  ) => Promise<unknown>;
  readonly isBacklogged: () => boolean;
  readonly sessionDetached?: (owner: string) => void;
  /** Whether a page session, by owner as `send` names it, gets the page's screencast frames. */
  readonly receivesScreencast: (owner: string | undefined) => boolean;
  /** Acknowledges a native screencast frame, letting Chromium send the next one. */
  readonly ackScreencastFrame: (frameId: number) => void;
  /** The page's own CDP target id; Playwright keys the main frame by it. */
  readonly targetId: () => Promise<string>;
  readonly url: () => string;
  readonly title: () => string;
  readonly userAgent: () => string;
  /** The desktop and its server share a disk; download paths need no translation. */
  readonly setDownloadDirectory: (directory: string | null) => void;
}

export interface CdpRelayConnection {
  readonly receive: (raw: string) => void;
  readonly event: (method: string, params: unknown, sessionId: string | undefined) => void;
}

const EXTRA_PAGE_NETWORK_EVENTS: ReadonlySet<string> = new Set([
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceivedExtraInfo",
  "Network.dataReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
]);
const EXTRA_PAGE_RUNTIME_EVENTS: ReadonlySet<string> = new Set(["Runtime.consoleAPICalled"]);

// Only diagnostics can be shed. Dropping a binding, context or lifecycle event can
// leave Playwright waiting forever. Share the budget across all sessions on the tab.
const DIAGNOSTIC_EVENTS = new Set([
  "Runtime.consoleAPICalled",
  "Runtime.exceptionThrown",
  "Runtime.exceptionRevoked",
  "Log.entryAdded",
]);
const DIAGNOSTICS_PER_SECOND = 200;
const DIAGNOSTIC_SIZE_PER_SECOND = 1024 * 1024;
// A page throwing in a loop makes Chromium queue far more in the main process than any
// listener drains; only closing the relay, which turns the tab's Runtime domain off, stops it.
// A burst that ends, such as a few thousand logs from one click, must not close it.
const DIAGNOSTIC_FLOOD_PER_SECOND = 2_000;
const DIAGNOSTIC_FLOOD_SECONDS = 3;

interface CdpCommand {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

const isCommand = (value: unknown): value is CdpCommand =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { id?: unknown }).id === "number" &&
  typeof (value as { method?: unknown }).method === "string";

// Bounds JSON size before stringify allocates it: a string costs its length, or six
// code units per char if JSON may escape it. Strings are charged the worst case and
// scanned only once that overflows, so multi-MB screencast frames skip the scan.
const MAX_CDP_PAYLOAD_SIZE = 64 * 1024 * 1024;
const MAY_ESCAPE = /[^\x20\x21\x23-\x5b\x5d-\ud7ff\ue000-\uffff]/;

const payloadSizeBound = (message: unknown, tighten = false) => {
  let remaining = MAX_CDP_PAYLOAD_SIZE;
  const unscanned: Array<string> = [];
  const reclaim = (floor: number) => {
    while (remaining < floor && unscanned.length > 0) {
      const text = unscanned.pop()!;
      if (!MAY_ESCAPE.test(text)) remaining += text.length * 5;
    }
  };
  const charge = (size: number) => {
    remaining -= size;
    reclaim(0);
    return remaining >= 0;
  };
  const chargeString = (text: string) => {
    unscanned.push(text);
    return charge(text.length * 6 + 3);
  };
  const visit = (value: unknown): boolean => {
    if (!(typeof value === "string" ? chargeString(value) : charge(26))) return false;
    if (typeof value !== "object" || value === null) return true;
    if (Array.isArray(value)) return value.every(visit);
    return Object.entries(value).every(([key, item]) => chargeString(key) && visit(item));
  };
  if (!visit(message)) return Infinity;
  // Reclaim pessimistic 6x string bounds for diagnostics so the 1 MiB/s budget
  // tracks actual ASCII sizes while multi-MB screencast frames still skip scanning.
  if (tighten) reclaim(MAX_CDP_PAYLOAD_SIZE);
  return MAX_CDP_PAYLOAD_SIZE - remaining;
};

const BROWSER_CONTEXT_ID = "t3-preview";
const ANNOUNCE = Symbol("announce");
const PAGE_SESSION_ID = "t3-preview-page";

const ACKNOWLEDGED = new Set([
  "Target.setDiscoverTargets",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.cancelDownload",
]);

export function createCdpRelayConnection(
  target: CdpRelayTarget,
  write: (message: string) => void,
  close: () => void,
): CdpRelayConnection {
  let closed = false;
  let initialized = false;
  let initialization: Promise<void> | undefined;
  let releaseInitialization: (() => void) | undefined;
  let initialEvents: Array<string> | undefined;
  let initialEventSize = 0;
  const closeRelay = () => {
    closed = true;
    initialEvents = undefined;
    initialEventSize = 0;
    releaseInitialization?.();
    releaseInitialization = undefined;
    close();
  };
  const finishInitialization = () => {
    const pending = initialEvents;
    initialized = true;
    initialEvents = undefined;
    initialEventSize = 0;
    if (!closed) for (const message of pending ?? []) write(message);
    releaseInitialization?.();
    releaseInitialization = undefined;
    initialization = undefined;
  };
  let diagnosticWindowEnd = 0;
  let diagnosticsLeft = 0;
  let diagnosticSizeLeft = 0;
  let diagnosticsSeen = 0;
  let floodedWindows = 0;
  let lastDiagnosticAt = Number.NEGATIVE_INFINITY;
  const send = (message: Record<string, unknown>) => {
    if (closed) return false;
    const method = message["method"];
    const diagnostic = typeof method === "string" && DIAGNOSTIC_EVENTS.has(method);
    if (diagnostic) {
      if (diagnosticsLeft === 0 || diagnosticSizeLeft <= 0 || target.isBacklogged()) return false;
      diagnosticsLeft--;
    }
    const size = payloadSizeBound(message, diagnostic);
    if (size <= MAX_CDP_PAYLOAD_SIZE) {
      if (diagnostic) {
        diagnosticSizeLeft -= size;
        if (diagnosticSizeLeft < 0) return false;
      }
      const encoded = JSON.stringify(message);
      // Playwright installs renderer listeners after its first frame-tree reply. Other
      // sessions can consume events immediately, including viewers and raw CDP callers.
      if (
        initialEvents !== undefined &&
        message["sessionId"] === PAGE_SESSION_ID &&
        typeof message["method"] === "string" &&
        /^(?:(?:Page|Runtime)\.|Target\.(?:attachedToTarget|detachedFromTarget)$)/.test(
          message["method"],
        )
      ) {
        initialEventSize += encoded.length;
        if (initialEventSize > MAX_CDP_PAYLOAD_SIZE) closeRelay();
        else initialEvents.push(encoded);
      } else write(encoded);
      return !closed;
    }
    // An error reply fails only that command. A dropped event would leave
    // Playwright out of step with the page, so the relay closes instead.
    if (typeof message["id"] === "number") {
      write(
        JSON.stringify({
          id: message["id"],
          error: { code: -32000, message: "CDP payload too large" },
          ...(message["sessionId"] === undefined ? {} : { sessionId: message["sessionId"] }),
        }),
      );
      return false;
    }
    closeRelay();
    return false;
  };
  let attached = false;
  let downloadEventsEnabled = false;
  /** Relay-created page sessions share one real debugger; child frame sessions retain their own ids. */
  const sessions = new Map<string, "browser" | "page">([[PAGE_SESSION_ID, "page"]]);
  const extraNetworkEnabled = new Set<string>();
  const extraRuntimeEnabled = new Set<string>();
  // Chromium sends a binding's calls only to the session that added it; the shared debugger sends them to all.
  const bindingsBySession = new Map<string, Set<string>>();
  // Each page session holds one unacknowledged frame and keeps the newest one skipped meanwhile.
  const unackedFrames = new Map<string, number>();
  const skippedFrames = new Map<string, Record<string, unknown>>();
  // Chromium keeps a few frames in flight and reuses one frame id per run, so pacing it means
  // leaving frames every session is busy for unacknowledged and releasing one per consumer ack.
  const heldNativeFrames: Array<number> = [];
  const releaseHeldFramesWithoutHolders = () => {
    if (skippedFrames.size === 0)
      for (const frameId of heldNativeFrames.splice(0)) target.ackScreencastFrame(frameId);
  };
  const sendFrame = (sessionId: string, params: Record<string, unknown>) => {
    unackedFrames.set(sessionId, params["sessionId"] as number);
    send({ method: "Page.screencastFrame", params, sessionId });
  };
  let sessionSequence = 0;
  const newSession = (kind: "browser" | "page") => {
    const sessionId = `t3-preview-${kind}-${++sessionSequence}`;
    sessions.set(sessionId, kind);
    return sessionId;
  };
  const targetInfo = async () => ({
    targetId: await target.targetId(),
    type: "page",
    title: target.title(),
    url: target.url(),
    attached: true,
    canAccessOpener: false,
    browserContextId: BROWSER_CONTEXT_ID,
  });

  const browserCommand = async (command: CdpCommand): Promise<unknown> => {
    if (ACKNOWLEDGED.has(command.method)) return {};
    switch (command.method) {
      case "Browser.setDownloadBehavior": {
        const directory = command.params?.["downloadPath"];
        const allowed = command.params?.["behavior"] !== "deny" && typeof directory === "string";
        // Browser-scoped behavior targets Electron's app session; preview paths belong to will-download.
        const result = await target.send(
          "Page.setDownloadBehavior",
          { behavior: command.params?.["behavior"] === "deny" ? "deny" : "default" },
          undefined,
        );
        target.setDownloadDirectory(allowed ? directory : null);
        downloadEventsEnabled = command.params?.["eventsEnabled"] === true;
        return result;
      }
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Electron",
          revision: "",
          userAgent: target.userAgent(),
          jsVersion: "",
        };
      case "Target.getTargetInfo":
        return {
          targetInfo: {
            targetId: "browser",
            type: "browser",
            title: "",
            url: "",
            attached: true,
            canAccessOpener: false,
          },
        };
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.getTargets":
        return { targetInfos: [await targetInfo()] };
      case "Target.attachToBrowserTarget":
        return { sessionId: newSession("browser") };
      case "Target.attachToTarget": {
        const targetId = command.params?.["targetId"];
        if (targetId !== (await target.targetId()))
          throw new Error("Only this preview tab's page can be attached.");
        return { sessionId: newSession("page") };
      }
      case "Target.detachFromTarget": {
        const sessionId = command.params?.["sessionId"];
        if (
          typeof sessionId === "string" &&
          sessionId !== PAGE_SESSION_ID &&
          sessions.delete(sessionId)
        ) {
          extraNetworkEnabled.delete(sessionId);
          extraRuntimeEnabled.delete(sessionId);
          bindingsBySession.delete(sessionId);
          unackedFrames.delete(sessionId);
          skippedFrames.delete(sessionId);
          releaseHeldFramesWithoutHolders();
          target.sessionDetached?.(sessionId);
          // Playwright keeps a detached session until this event. A targetId on its root session
          // would close the whole page, so it is left out.
          send({
            method: "Target.detachedFromTarget",
            params: { sessionId },
            ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId }),
          });
        }
        return {};
      }
      case "Target.setAutoAttach": {
        if (attached) return {};
        attached = true;
        const info = await targetInfo();
        return {
          [ANNOUNCE]: {
            method: "Target.attachedToTarget",
            params: { sessionId: PAGE_SESSION_ID, targetInfo: info, waitingForDebugger: false },
          },
        };
      }
      default:
        throw new Error(`Not supported for a desktop preview tab: ${command.method}`);
    }
  };

  let runtimeReset: Promise<unknown> | undefined;

  const pageCommand = (command: CdpCommand, received?: () => void): Promise<unknown> => {
    const child = sessions.get(command.sessionId!) === "page" ? undefined : command.sessionId;
    const owner =
      child === undefined && command.sessionId !== PAGE_SESSION_ID ? command.sessionId : undefined;
    if (owner !== undefined) {
      if (command.method === "Network.enable") extraNetworkEnabled.add(owner);
      else if (command.method === "Runtime.enable") extraRuntimeEnabled.add(owner);
    }
    const binding = command.params?.["name"];
    if (child === undefined && typeof binding === "string") {
      const sessionId = command.sessionId!;
      if (command.method === "Runtime.addBinding") {
        const names = bindingsBySession.get(sessionId) ?? new Set();
        bindingsBySession.set(sessionId, names.add(binding));
      } else if (command.method === "Runtime.removeBinding") {
        bindingsBySession.get(sessionId)?.delete(binding);
      }
    }
    // Child frames/workers pause on auto-attach until resumed; only the main page can skip this command.
    if (command.method === "Runtime.runIfWaitingForDebugger" && child === undefined) {
      return Promise.resolve({});
    }
    // Playwright asks for this on every page; the host emulates focus only while it is in use.
    if (command.method === "Emulation.setFocusEmulationEnabled") return Promise.resolve({});
    if (command.method === "Page.screencastFrameAck" && child === undefined) {
      // A restart keeps the slot too, or restarting would let frames past an unacknowledged one.
      const sessionId = command.sessionId!;
      if (unackedFrames.get(sessionId) === command.params?.["sessionId"]) {
        unackedFrames.delete(sessionId);
        const skipped = skippedFrames.get(sessionId);
        skippedFrames.delete(sessionId);
        if (
          skipped !== undefined &&
          target.receivesScreencast(sessionId === PAGE_SESSION_ID ? undefined : sessionId)
        )
          sendFrame(sessionId, skipped);
        const released = heldNativeFrames.shift();
        if (released !== undefined) target.ackScreencastFrame(released);
      }
      return Promise.resolve({});
    }
    if (command.method === "Page.stopScreencast" && child === undefined) {
      skippedFrames.delete(command.sessionId!);
      releaseHeldFramesWithoutHolders();
    }
    // A frame can load after the snapshot while Playwright's empty world script waits for the reply.
    if (
      command.sessionId === PAGE_SESSION_ID &&
      command.method === "Page.addScriptToEvaluateOnNewDocument" &&
      command.params?.["source"] === "" &&
      typeof command.params["worldName"] === "string"
    ) {
      return target.send(
        command.method,
        { ...command.params, runImmediately: true },
        undefined,
        owner,
      );
    }
    // The shared debugger keeps Runtime enabled after an earlier connection, and a repeated
    // enable reports no existing contexts; Playwright waits for them, so reset once per connection.
    if (command.method === "Runtime.enable" && child === undefined) {
      runtimeReset ??= target.send("Runtime.disable", {}, undefined, owner).catch(() => undefined);
      return runtimeReset.then(() =>
        target.send(command.method, command.params ?? {}, undefined, owner),
      );
    }
    return received === undefined
      ? target.send(command.method, command.params ?? {}, child, owner)
      : target.send(command.method, command.params ?? {}, child, owner, received);
  };

  return {
    receive: (raw) => {
      if (closed) return;
      let command: unknown;
      try {
        command = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isCommand(command)) return;
      const initializesPage =
        !initialized &&
        initialization === undefined &&
        command.sessionId === PAGE_SESSION_ID &&
        command.method === "Page.getFrameTree";
      if (initializesPage)
        initialization = new Promise<void>((resolve) => {
          releaseInitialization = resolve;
        });
      const run = () =>
        command.sessionId === undefined || sessions.get(command.sessionId) === "browser"
          ? browserCommand(command)
          : pageCommand(
              command,
              initializesPage
                ? () => {
                    if (!closed) initialEvents = [];
                  }
                : undefined,
            );
      const result =
        initialization !== undefined &&
        !initializesPage &&
        command.sessionId === PAGE_SESSION_ID &&
        // Crash detection must work even when the renderer never returns its frame tree.
        command.method !== "Inspector.enable"
          ? initialization.then(() => {
              if (closed) throw new Error("The preview relay closed during initialization.");
              return run();
            })
          : run();
      const route = command.sessionId === undefined ? {} : { sessionId: command.sessionId };
      // Reply as commands finish so slow commands cannot block later replies.
      void result.then(
        (value) => {
          const announce =
            typeof value === "object" && value !== null && ANNOUNCE in value
              ? (value as { [ANNOUNCE]: Record<string, unknown> })[ANNOUNCE]
              : undefined;
          const sent = send({ id: command.id, result: announce ? {} : (value ?? {}), ...route });
          if (initializesPage) {
            if (sent) finishInitialization();
            else if (!closed) closeRelay();
          }
          if (announce) send(announce);
        },
        (cause: unknown) => {
          send({
            id: command.id,
            error: {
              code: -32000,
              message: cause instanceof Error ? cause.message : String(cause),
            },
            ...route,
          });
          if (initializesPage && !closed) closeRelay();
        },
      );
    },
    event: (method, params, sessionId) => {
      if (!attached || closed) return;
      if (DIAGNOSTIC_EVENTS.has(method)) {
        const now = performance.now();
        if (now >= diagnosticWindowEnd) {
          // A full second without diagnostics ends the streak, so separate bursts never add up.
          const unbroken = now - lastDiagnosticAt < 1_000;
          floodedWindows =
            unbroken && diagnosticsSeen > DIAGNOSTIC_FLOOD_PER_SECOND ? floodedWindows + 1 : 0;
          diagnosticWindowEnd = now + 1_000;
          diagnosticsLeft = DIAGNOSTICS_PER_SECOND;
          diagnosticSizeLeft = DIAGNOSTIC_SIZE_PER_SECOND;
          diagnosticsSeen = 0;
        }
        lastDiagnosticAt = now;
        if (
          ++diagnosticsSeen > DIAGNOSTIC_FLOOD_PER_SECOND &&
          floodedWindows >= DIAGNOSTIC_FLOOD_SECONDS - 1
        ) {
          closeRelay();
          return;
        }
      }
      if (method.startsWith("Page.download")) method = method.replace("Page.", "Browser.");
      // Download events are the browser's; Playwright listens on its root session.
      if (method.startsWith("Browser.download")) {
        if (downloadEventsEnabled) send({ method, params });
        return;
      }
      // Electron reports the page's own events with an empty session id.
      if (sessionId) {
        send({ method, params, sessionId });
        return;
      }
      if (method === "Page.screencastFrame") {
        const frame = (params ?? {}) as Record<string, unknown>;
        const frameId = frame["sessionId"];
        if (typeof frameId !== "number") return;
        let held = false;
        let delivered = false;
        for (const [id, kind] of sessions) {
          if (kind !== "page") continue;
          if (!target.receivesScreencast(id === PAGE_SESSION_ID ? undefined : id)) continue;
          if (unackedFrames.has(id)) {
            skippedFrames.set(id, frame);
            held = true;
          } else {
            sendFrame(id, frame);
            delivered = true;
          }
        }
        if (held && !delivered) heldNativeFrames.push(frameId);
        else target.ackScreencastFrame(frameId);
        return;
      }
      if (method === "Page.frameResized") {
        // Buffered frames belong to the previous viewport. Keep the consumer ack slots.
        skippedFrames.clear();
        releaseHeldFramesWithoutHolders();
      }
      const binding =
        method === "Runtime.bindingCalled"
          ? ((params as { name?: string } | null)?.name ?? "")
          : undefined;
      for (const [id, kind] of sessions) {
        if (kind !== "page") continue;
        if (binding !== undefined && !bindingsBySession.get(id)?.has(binding)) continue;
        if (id !== PAGE_SESSION_ID) {
          if (EXTRA_PAGE_NETWORK_EVENTS.has(method) && !extraNetworkEnabled.has(id)) continue;
          if (EXTRA_PAGE_RUNTIME_EVENTS.has(method) && !extraRuntimeEnabled.has(id)) continue;
        }
        if (!send({ method, params, sessionId: id })) return;
      }
    },
  };
}
