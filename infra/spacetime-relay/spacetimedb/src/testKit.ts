import type * as NodeCrypto from "node:crypto";

import type { Http } from "./http.ts";

export const pem = (key: NodeCrypto.KeyObject) =>
  key.export({ format: "pem", type: "pkcs8" }).toString();

export type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

export type Reply = ReturnType<Http["fetch"]>;

export function recordingHttp(respond: (request: RecordedRequest, count: number) => Reply) {
  const requests: RecordedRequest[] = [];
  const http: Http = {
    fetch(url, init) {
      const request = { url, method: init.method, headers: init.headers, body: init.body };
      requests.push(request);
      return respond(request, requests.length);
    },
  };
  return { http, requests };
}

export const jsonReply = (status: number, body: unknown): Reply => ({
  status,
  text: () => JSON.stringify(body),
});
