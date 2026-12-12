import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { findServerOf } from "./threadFind.ts";

const codex = ProviderInstanceId.make("codex");
const withSkills = (threadFindServerSkills: boolean) =>
  ServerConfigFixtures.serverConfig({
    threadFindServerSkills,
    providers: [
      {
        instanceId: codex,
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: "1.0.0",
        checkedAt: "2026-11-01T00:00:00.000Z",
        models: [],
        skills: [
          {
            name: "review",
            displayName: "Review",
            path: "/skills/review",
            enabled: true,
          },
        ],
      },
    ],
  });
const thread: Parameters<typeof findServerOf>[1] = {
  theme: "light",
  provider: codex,
  cwd: "/workspace/app",
};

it("names the thread's provider to a server that labels skills itself, as apps/web", () => {
  assert.deepStrictEqual(findServerOf(withSkills(true), thread), {
    progressive: false,
    theme: "light",
    providerInstanceId: codex,
    skills: null,
  });
});

it("tells an older server the provider's skill labels, as apps/web", () => {
  assert.deepStrictEqual(findServerOf(withSkills(false), thread).skills, [
    { name: "review", displayName: "Review" },
  ]);
});
