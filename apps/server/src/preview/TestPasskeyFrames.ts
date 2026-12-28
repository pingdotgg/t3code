import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CDPSession } from "playwright-core";

const attachFrames = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: false,
  filter: [{ type: "iframe" }],
};

const setup = [
  { method: "Fetch.enable", params: { patterns: [{ resourceType: "Document" }] } },
  { method: "Network.setBypassServiceWorker", params: { bypass: true } },
  { method: "Target.setAutoAttach", params: attachFrames },
  { method: "Runtime.runIfWaitingForDebugger", params: {} },
];

const FrameMessage = Schema.Struct({ sessionId: Schema.String, message: Schema.String });
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        method: Schema.Literal("Target.attachedToTarget"),
        params: Schema.Struct({ sessionId: Schema.String }),
      }),
      Schema.Struct({
        method: Schema.Literal("Target.receivedMessageFromTarget"),
        params: FrameMessage,
      }),
      Schema.Struct({
        method: Schema.Literal("Fetch.requestPaused"),
        params: Schema.Struct({
          requestId: Schema.String,
          request: Schema.Struct({ url: Schema.String }),
        }),
      }),
      Schema.Struct({ id: Schema.Number, result: Schema.Struct({}) }),
      Schema.Struct({ id: Schema.Number, error: Schema.Struct({ message: Schema.String }) }),
    ]),
  ),
);

type Relay = (message: typeof FrameMessage.Type) => void;

/**
 * Playwright routes only the first hop. A separate frame target must intercept redirects
 * before its first script runs, earlier than Playwright's framenavigated event.
 */
export async function guardTestPasskeyFrames(
  cdp: CDPSession,
  origin: string,
  onSetupError: (reason: string) => void,
) {
  // Playwright's public CDPSession cannot address a flat child session by id.
  const root: Relay = (message) => {
    // A removed frame can lose its session before Chromium receives the reply.
    void cdp.send("Target.sendMessageToTarget", message).catch(Function.constVoid);
  };
  // Reserve ids 1 through setup.length in each session for its ordered setup replies.
  let sequence = setup.length;
  const start = (relay: Relay, sessionId: string, step = 0) => {
    const command = setup[step];
    if (command) relay({ sessionId, message: JSON.stringify({ id: step + 1, ...command }) });
  };
  const receive = (relay: Relay, { sessionId, message }: typeof FrameMessage.Type): void => {
    const event = Option.getOrUndefined(decode(message));
    if (!event) return;
    // Only successful setup replies advance the frame. Never resume an unguarded target.
    if ("id" in event) {
      if (event.id > setup.length) return;
      if ("error" in event) return onSetupError(event.error.message);
      return start(relay, sessionId, event.id);
    }
    const send = (method: string, params: object) =>
      relay({ sessionId, message: JSON.stringify({ id: ++sequence, method, params }) });
    const nested: Relay = (data) => send("Target.sendMessageToTarget", data);
    switch (event.method) {
      case "Target.attachedToTarget":
        return start(nested, event.params.sessionId);
      case "Target.receivedMessageFromTarget":
        return receive(nested, event.params);
      case "Fetch.requestPaused": {
        const { requestId, request } = event.params;
        if (URL.parse(request.url)?.origin !== origin)
          return send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return send("Fetch.continueRequest", { requestId });
      }
    }
  };
  cdp.on("Target.attachedToTarget", ({ sessionId }) => start(root, sessionId));
  cdp.on("Target.receivedMessageFromTarget", (event) => receive(root, event));
  await cdp.send("Target.setAutoAttach", attachFrames);
}
