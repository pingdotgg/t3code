import {
  BotCodingRun,
  BotComputerLeaseRef,
  BotComputerStatusResponse,
  type BotComputerAction,
  type BotComputerControlRequest,
} from "@t3tools/contracts/botComputers";
import * as Schema from "effect/Schema";

/**
 * TruSphere's bot-computer API, called from the browser with the user's TruSphere session.
 * TruSphere must allow this app's origin (credentialed CORS and the screen socket's Origin
 * check); until it does every call fails with `unauthorized` and the tab says so.
 */
export class BotComputerRequestError extends Schema.TaggedError<BotComputerRequestError>()(
  "BotComputerRequestError",
  {
    kind: Schema.Literals(["unauthorized", "forbidden", "notFound", "conflict", "failed"]),
    message: Schema.String,
  },
) {}

const decodeStatus = Schema.decodeUnknownSync(BotComputerStatusResponse);
const decodeLease = Schema.decodeUnknownSync(BotComputerLeaseRef);
const decodeRuns = Schema.decodeUnknownSync(Schema.Array(BotCodingRun));

const errorKind = (status: number): BotComputerRequestError["kind"] =>
  status === 401
    ? "unauthorized"
    : status === 403
      ? "forbidden"
      : status === 404
        ? "notFound"
        : status === 409
          ? "conflict"
          : "failed";

export function makeBotComputerClient(truSphereUrl: string, trusphereBotId: string) {
  const base = new URL(
    `/api/v1/bots/${encodeURIComponent(trusphereBotId)}/`,
    truSphereUrl,
  ).toString();

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(
        new URL(path, base),
        body === undefined
          ? { method, credentials: "include" }
          : {
              method,
              credentials: "include",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      );
    } catch {
      // A refused CORS preflight lands here too, with no status to read.
      throw new BotComputerRequestError({
        kind: "unauthorized",
        message: "TruSphere could not be reached.",
      });
    }
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error =
        json !== null && typeof json === "object" && "error" in json ? json.error : null;
      throw new BotComputerRequestError({
        kind: errorKind(response.status),
        message: typeof error === "string" ? error : `TruSphere answered ${response.status}.`,
      });
    }
    // TruSphere wraps every answer as `{ success, data }`.
    return json !== null && typeof json === "object" && "data" in json ? json.data : json;
  }

  return {
    status: async () => decodeStatus(await call("GET", "computer")),
    act: async (action: Exclude<BotComputerAction, { _tag: "setAccess" }>): Promise<void> => {
      switch (action._tag) {
        case "make":
          await call("POST", "computer", {});
          return;
        case "wake":
        case "restart":
          await call("POST", `computer/${action._tag}`, {});
          return;
        case "sleep":
          await call("POST", "computer/sleep", action.force ? { force: true } : {});
          return;
        case "rebuild":
          await call("POST", "computer/rebuild", { confirmName: action.confirmName });
          return;
        case "delete":
          await call("DELETE", "computer", { confirmName: action.confirmName });
          return;
        case "retryCleanup":
          await call("POST", "computer/retry-cleanup", {});
          return;
      }
    },
    takeControl: async (request: BotComputerControlRequest) =>
      decodeLease(await call("POST", "computer/control", request)),
    beat: async (lease: BotComputerLeaseRef) => {
      await call("POST", "computer/control/beat", lease);
    },
    handBack: async (lease: BotComputerLeaseRef) => {
      await call("DELETE", "computer/control", lease);
    },
    setPrivateSetup: async (lease: BotComputerLeaseRef, enabled: boolean) => {
      await call("POST", "computer/control/private-setup", { ...lease, enabled });
    },
    codingRuns: async () => decodeRuns(await call("GET", "coding-runs")),
    cancelCodingRun: async (runId: string) => {
      await call("POST", `coding-runs/${encodeURIComponent(runId)}/cancel`, {});
    },
  };
}

export type BotComputerClient = ReturnType<typeof makeBotComputerClient>;
