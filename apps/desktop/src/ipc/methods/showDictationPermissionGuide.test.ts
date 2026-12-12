import { expect, it, vi } from "vite-plus/test";
import { showDictationPermissionGuide } from "./showDictationPermissionGuide.ts";

it.each(["inputMonitoring", "accessibility"] as const)(
  "opens the guide once for missing %s and uses fresh status checks",
  async (permission) => {
    let granted = false;
    const check = vi.fn(async () =>
      JSON.stringify({
        type: "permissions",
        accessibility: true,
        inputMonitoring: true,
        [permission]: granted,
      }),
    );
    const guide = vi.fn(async (isGranted: () => Promise<boolean>) => {
      expect(await isGranted()).toBe(false);
      granted = true;
      expect(await isGranted()).toBe(true);
    });
    await showDictationPermissionGuide(permission, check, guide);
    await showDictationPermissionGuide(permission, check, guide);
    expect(guide).toHaveBeenCalledOnce();
  },
);

it("surfaces invalid permission output", async () => {
  const guide = vi.fn();
  await expect(
    showDictationPermissionGuide("accessibility", async () => "{}", guide),
  ).rejects.toThrow("invalid permission status");
  expect(guide).not.toHaveBeenCalled();
});
