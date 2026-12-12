import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { ApproveAgentMessage, ApproveAgentView, LoadConnectApproval } from "./ApproveAgentView.ts";

const environmentId = EnvironmentId.make("env-1");
const request = { client_id: "agent", redirect_uri: "http://127.0.0.1:9/cb", state: "s1" };
const signedIn = { status: "signed-in" as const, account: null };

it.effect("loads the approval for the route's environment and OAuth request", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ApproveAgentView, { environmentId, request });
    s.send(ApproveAgentMessage.ReceivedCloudAuth({ auth: signedIn }))
      .expectExact(LoadConnectApproval.make({ environmentId, query: request }))
      .resolve(LoadConnectApproval, ApproveAgentMessage.FailedLoadApproval({ message: "gone" }));
    assert.deepStrictEqual(s.model.loaded, { _tag: "Invalid", message: "gone" });
  }),
);

it.effect("without an environment in the route, nothing loads", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ApproveAgentView, { environmentId: null, request: {} });
    s.send(ApproveAgentMessage.ReceivedCloudAuth({ auth: signedIn })).expectNone();
    assert.isFalse(s.model.loadStarted);
  }),
);
