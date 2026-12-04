import { assert, describe, it } from "@effect/vitest";

import { doubaoAuthFromStatus, doubaoModelsFromList } from "./status.ts";

describe("DoubaoProvider status", () => {
  it("reads the signed-out state from `doubao auth status`", () => {
    assert.deepEqual(
      doubaoAuthFromStatus({
        code: 4,
        stdout: "",
        stderr: "login_required: 当前未登录，请运行 `doubao login` 登录",
      }),
      { status: "unauthenticated" },
    );
    assert.deepEqual(doubaoAuthFromStatus(undefined), { status: "unknown" });
  });

  it("reads a signed-in run as authenticated with masked account label", () => {
    assert.deepEqual(
      doubaoAuthFromStatus({
        code: 0,
        stdout: "设备 ID：abc\n用户 ID：123\n",
        stderr: "",
      }),
      { status: "authenticated", label: "Doubao account" },
    );
    assert.deepEqual(
      doubaoAuthFromStatus({
        code: 0,
        stdout: "设备 ID：dev-001\n用户 ID：123456789\n",
        stderr: "",
      }),
      { status: "authenticated", label: "Doubao (…6789)" },
    );
    assert.deepEqual(
      doubaoAuthFromStatus({
        code: 0,
        stdout: "Device ID: dev-001\nUser ID: abcdef9876\n",
        stderr: "",
      }),
      { status: "authenticated", label: "Doubao (…9876)" },
    );
  });

  it("keeps an unchecked stored session as unknown", () => {
    assert.deepEqual(
      doubaoAuthFromStatus({
        code: 0,
        stdout: "检测到保存的会话，但尚未进行在线验证，当前无法确认登录状态。\n",
        stderr: "",
      }),
      { status: "unknown" },
    );
  });

  it("turns `doubao model list --json` into a catalog with a default alias", () => {
    const models = doubaoModelsFromList({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        result: {
          type: "model_list",
          models: [
            {
              id: "doubao-2.1-pro",
              name: "豆包 2.1 Pro",
              is_default: true,
              efforts: ["low", "medium", "high"],
              default_effort: "high",
            },
            { id: "doubao-2.1-lite", name: "豆包 2.1 Lite", efforts: [] },
          ],
        },
      }),
    });
    assert.equal(models?.[0]?.slug, "default");
    assert.equal(models?.[0]?.name, "豆包 2.1 Pro");
    assert.deepEqual(models?.[0]?.aliases, ["doubao-2.1-pro"]);
    assert.equal(models?.[1]?.slug, "doubao-2.1-lite");
    assert.deepEqual(
      models?.[1]?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
      [],
    );
    const effort = models?.[0]?.capabilities?.optionDescriptors?.[0];
    assert.equal(effort?.id, "effort");
    assert.equal(
      effort?.type === "select" ? effort.options.find((option) => option.isDefault)?.id : undefined,
      "high",
    );
  });

  it("keeps the built-in catalog when the list fails or is empty", () => {
    assert.equal(doubaoModelsFromList({ code: 1, stdout: "" }), undefined);
    assert.equal(doubaoModelsFromList({ code: 0, stdout: '{"models":[]}' }), undefined);
    assert.equal(doubaoModelsFromList({ code: 0, stdout: "not json" }), undefined);
  });
});
