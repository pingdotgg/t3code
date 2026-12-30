// oxlint-disable effecttsgo/node-builtin-import -- plays the webhook's receiver outside the server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as WebhookService from "../admin/WebhookService.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { layerDb, TEST_CONFIG } from "./cloudDb.ts";

export interface Received {
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
  readonly json: Record<string, any>;
}

interface Answer {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

/** A SIEM on this machine. It keeps what it gets, and answers what a test tells it to. */
export const startWebhookReceiver = async () => {
  const received: Array<Received> = [];
  const waiting = new Set<() => void>();
  const state: { answer: Answer | ((request: Received) => Answer | Promise<Answer>) } = {
    answer: { status: 204 },
  };
  const server = NodeHttp.createServer((request, response) => {
    void NodeStreamConsumers.text(request).then(async (body) => {
      const arrived = { headers: request.headers, body, json: JSON.parse(body) };
      received.push(arrived);
      for (const check of waiting) check();
      const { answer } = state;
      const {
        status,
        headers,
        body: text,
      } = typeof answer === "function" ? await answer(arrived) : answer;
      response.writeHead(status, headers).end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    state,
    /** The first request that matches, which may still have to come. */
    next: (matches: (request: Received) => boolean) =>
      new Promise<Received>((resolve) => {
        const check = () => {
          const found = received.find(matches);
          if (!found) return;
          waiting.delete(check);
          resolve(found);
        };
        waiting.add(check);
        check();
      }),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
};
export type WebhookReceiver = Awaited<ReturnType<typeof startWebhookReceiver>>;

/** Checks a request the way the documentation tells receivers to. */
export const isSignedWith = (secret: string, { headers, body }: Received) => {
  const expected = NodeCrypto.createHmac("sha256", secret)
    .update(`${String(headers["x-cabricode-timestamp"])}.${body}`)
    .digest("hex");
  return headers["x-cabricode-signature-256"] === `sha256=${expected}`;
};

/** The service without its server, so no worker takes a delivery before a test does. */
export const startWebhookService = async (publicOrigin: string) => {
  const runtime = ManagedRuntime.make(
    WebhookService.layer.pipe(
      Layer.provideMerge(layerDb),
      Layer.provide(Layer.succeed(CloudConfig.CloudConfig, { ...TEST_CONFIG, publicOrigin })),
    ),
  );
  return {
    db: await runtime.runPromise(Effect.map(CloudDb.CloudDb, ({ handle }) => handle)),
    use: <A, E>(use: (service: WebhookService.WebhookService["Service"]) => Effect.Effect<A, E>) =>
      runtime.runPromise(Effect.flatMap(WebhookService.WebhookService, use)),
    stop: () => runtime.dispose(),
  };
};
