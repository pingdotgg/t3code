// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off effectFnOpportunity:off -- this module is the deliberate production network boundary; tests inject the same ports without network access.
import * as NodeDnsPromises from "node:dns/promises";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface BotMcpHttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
}

export interface BotMcpHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export class BotMcpHttpTransportError extends Schema.TaggedError<BotMcpHttpTransportError>()(
  "BotMcpHttpTransportError",
  {
    operation: Schema.String,
    host: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The MCP HTTP ${this.operation} request failed.`;
  }
}

export class BotMcpHttpTransport extends Context.Service<
  BotMcpHttpTransport,
  {
    readonly execute: (
      request: BotMcpHttpRequest,
    ) => Effect.Effect<BotMcpHttpResponse, BotMcpHttpTransportError>;
  }
>()("@t3tools/bot-core/mcp/BotMcpHttp/BotMcpHttpTransport") {}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
};

/** Production fetch transport. Redirects are manual so the caller can refuse every 3xx. */
export const layerFetch = Layer.succeed(BotMcpHttpTransport, {
  execute: (request) =>
    Effect.tryPromise({
      try: async () => {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers ?? {},
          body: request.body ?? null,
          redirect: "manual",
        });
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return {
          status: response.status,
          headers,
          body: await response.text(),
        };
      },
      catch: (cause) =>
        new BotMcpHttpTransportError({
          operation: request.method,
          host: hostOf(request.url),
          cause,
        }),
    }),
});

export class BotMcpDnsError extends Schema.TaggedError<BotMcpDnsError>()("BotMcpDnsError", {
  host: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "Failed to resolve the MCP service host.";
  }
}

export class BotMcpDnsResolver extends Context.Service<
  BotMcpDnsResolver,
  {
    readonly lookup: (hostname: string) => Effect.Effect<ReadonlyArray<string>, BotMcpDnsError>;
  }
>()("@t3tools/bot-core/mcp/BotMcpHttp/BotMcpDnsResolver") {}

export const layerNodeDns = Layer.succeed(BotMcpDnsResolver, {
  lookup: (hostname) =>
    Effect.tryPromise({
      try: async () =>
        (await NodeDnsPromises.lookup(hostname, { all: true, verbatim: true })).map(
          (entry) => entry.address,
        ),
      catch: (cause) => new BotMcpDnsError({ host: hostname, cause }),
    }),
});
