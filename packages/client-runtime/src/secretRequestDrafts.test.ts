import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  clearSecretRequestDraftsEnvironment,
  readSecretRequestDraft,
  secretRequestDraftKey,
  updateSecretRequestDraft,
} from "./secretRequestDrafts.ts";

it("drops an environment's typed values when that environment is removed", () => {
  const item = { threadId: ThreadId.make("thread"), id: TurnItemId.make("request") };
  const removed = secretRequestDraftKey("env-a", item);
  const kept = secretRequestDraftKey("env-b", item);
  updateSecretRequestDraft(removed, { values: { user: "a" } });
  updateSecretRequestDraft(kept, { values: { user: "a" } });
  updateSecretRequestDraft(kept, { values: { token: "b" } });

  clearSecretRequestDraftsEnvironment("env-a");

  expect(readSecretRequestDraft(removed).values).toEqual({});
  expect(readSecretRequestDraft(kept).values).toEqual({ user: "a", token: "b" });
});
