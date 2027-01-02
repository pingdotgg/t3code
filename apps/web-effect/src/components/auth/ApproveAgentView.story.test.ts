import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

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
