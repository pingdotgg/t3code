/// <reference lib="dom" />
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { stubIssueDetail } from "./issue-link-picker-fixture.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

const linkIssues = Effect.fn("scenario.linkIssues")(
  function* (origin: string, threadId: ThreadId) {
    const client = yield* rpcClient(T3_HOME, origin);
    const { thread } = yield* client["orchestration.getThreadProjection"]({ threadId });
    for (let index = 1; index <= 10; index++) {
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.issue.link",
        commandId: CommandId.make(yield* uuid),
        threadId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "example/demo",
        key: String(index),
        projectId: ProjectId.make(thread.projectId),
        url: `https://github.com/example/demo/issues/${index}`,
        displayKey: `#${index}`,
        title: `Linked issue ${index}`,
        source: "manual",
      });
    }
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test(
  "The sidebar issue badge counts only the linked issues that are still open",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Linked work", messages: ["first"] });
    await runPromise(linkIssues(app.baseUrl ?? "", ThreadId.make(thread.threadId)));
    await stubIssueDetail(browser, ["4", "5", "6", "7", "8", "9", "10"]);
    await t3.open(thread);
    const badge = screen.getByRole("button", /linked issues$/).first();
    await badge.waitFor();
    await expect
      .poll(() => badge.textContent(), { message: "Three of ten linked issues are open" })
      .toBe("+3");
    await app.screenshot("linked-issue-badge");
  },
);
