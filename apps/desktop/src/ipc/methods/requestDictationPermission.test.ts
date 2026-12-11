import { expect, it, vi } from "vite-plus/test";
import { requestDictationPermission } from "./requestDictationPermission.ts";

it.each(["inputMonitoring", "accessibility"] as const)(
  "guides %s while the OS prompt is pending",
  async (permission) => {
    const prompt = Promise.withResolvers<string>();
    let granted = false;
    const run = vi.fn(async (args: string[]) =>
      args[0] === "--request-permission"
        ? prompt.promise
        : JSON.stringify({
            type: "permissions",
            accessibility: true,
            inputMonitoring: true,
            [permission]: granted,
          }),
    );
    await requestDictationPermission(permission, run, async (check) => {
      expect(await check()).toBe(false);
      granted = true;
      expect(await check()).toBe(true);
      prompt.resolve("");
    });
    expect(run.mock.calls[0]).toEqual([["--request-permission", permission]]);
  },
);

it("surfaces invalid permission output", async () => {
  const guide = vi.fn();
  await expect(
    requestDictationPermission("accessibility", async () => "{}", guide),
  ).rejects.toThrow("invalid permission status");
  expect(guide).not.toHaveBeenCalled();
});
