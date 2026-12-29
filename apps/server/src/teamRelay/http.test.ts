import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";

import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayConnect from "./TeamRelayConnect.ts";
import * as TeamRelayHttp from "./http.ts";

class TeamRelayTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.teamRelay,
) {}

type Form = Parameters<TeamRelay.TeamRelay["Service"]["finishTruSphereSignIn"]>[0];

const handlerFor = (
  finish: (form: Form) => Effect.Effect<"relay" | "trusphere", TeamRelayError>,
  kind: "relay" | "trusphere" | null = "relay",
) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(TeamRelayTestApi).pipe(
      Layer.provide(TeamRelayHttp.layer),
      Layer.provide(
        Layer.mock(TeamRelay.TeamRelay)({
          finishTruSphereSignIn: finish,
          truSphereSignInKind: () => Effect.succeed(kind),
        }),
      ),
      Layer.provide(Layer.mock(TeamRelayConnect.TeamRelayConnect)({})),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
    ),
    { disableLogger: true },
  );

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const post = (body: string, headers: Record<string, string> = FORM) =>
  new Request("http://127.0.0.1:4321/api/team-relay/trusphere-return", {
    method: "POST",
    body,
    headers,
  });

describe("TruSphere return route", () => {
  it.live("binds with the posted token and answers a no-store page, with no T3 session", () =>
    Effect.gen(function* () {
      const forms: Form[] = [];
      const { handler, dispose } = handlerFor((form) =>
        Effect.sync(() => (forms.push(form), "relay" as const)),
      );
      const response = yield* Effect.promise(() =>
        handler(post(new URLSearchParams({ idToken: "tok.en", state: "s1" }).toString())),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(yield* Effect.promise(() => response.text())).toContain("Signed in to Ping");
      expect(forms).toEqual([{ state: "s1", idToken: "tok.en" }]);
      yield* Effect.promise(dispose);
    }),
  );

  it.live("shows why a sign-in was refused, escaped, and passes TruSphere's error on", () =>
    Effect.gen(function* () {
      const forms: Form[] = [];
      const { handler, dispose } = handlerFor((form) => {
        forms.push(form);
        return Effect.fail(
          new TeamRelayError({ reason: "refused", detail: `No <b>${form.error ?? "state"}</b>` }),
        );
      });
      const response = yield* Effect.promise(() => handler(post("state=s2&error=access_denied")));
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const page = yield* Effect.promise(() => response.text());
      expect(page).toContain("access_denied");
      expect(page).not.toContain("<b>");
      expect(forms).toEqual([{ state: "s2", error: "access_denied" }]);

      const unreachable = handlerFor(() =>
        Effect.fail(new TeamRelayError({ reason: "unreachable", detail: "relay down" })),
      );
      const down = yield* Effect.promise(() => unreachable.handler(post("state=s3&idToken=t")));
      expect(down.status).toBe(503);
      yield* Effect.promise(unreachable.dispose);
      yield* Effect.promise(dispose);
    }),
  );

  it.live("says the TruSphere connection didn't finish when a TruSphere-only connect fails", () =>
    Effect.gen(function* () {
      const refuse = () =>
        Effect.fail(new TeamRelayError({ reason: "refused", detail: "TruSphere refused it." }));
      const only = handlerFor(refuse, "trusphere");
      const page = yield* Effect.promise(() =>
        only.handler(post("state=s4&idToken=t")).then((response) => response.text()),
      );
      expect(page).toContain("TruSphere connection didn’t finish");
      expect(page).not.toContain("Ping sign-in");
      yield* Effect.promise(only.dispose);

      const relay = handlerFor(refuse, "relay");
      const relayPage = yield* Effect.promise(() =>
        relay.handler(post("state=s5&idToken=t")).then((response) => response.text()),
      );
      expect(relayPage).toContain("Ping sign-in didn’t finish");
      yield* Effect.promise(relay.dispose);
    }),
  );

  it.live("refuses a form without a state, another content type, or an oversized body", () =>
    Effect.gen(function* () {
      const forms: Form[] = [];
      const { handler, dispose } = handlerFor((form) =>
        Effect.sync(() => (forms.push(form), "relay" as const)),
      );
      const send = (body: string, headers?: Record<string, string>) =>
        Effect.promise(() => handler(post(body, headers))).pipe(
          Effect.map((response) => response.status),
        );
      expect(yield* send("idToken=t")).toBe(400);
      expect(
        yield* send('{"state":"s","idToken":"t"}', { "content-type": "application/json" }),
      ).toBe(415);
      expect(yield* send(`state=s&idToken=${"a".repeat(TeamRelayHttp.MAX_FORM_BYTES)}`)).toBe(413);
      expect(forms).toEqual([]);
      yield* Effect.promise(dispose);
    }),
  );
});
