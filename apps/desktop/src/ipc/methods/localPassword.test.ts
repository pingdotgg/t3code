import { expect, it } from "vite-plus/test";
import { performLocalPassword } from "./localPasswordAction.ts";

it("only resolves the linked field after a fresh local confirmation and discards stale results", async () => {
  let stored: string | null = null;
  let focused = true;
  let consent = false;
  const reads: string[] = [];
  const device = {
    focused: () => focused,
    get: async () => stored,
    set: async (value: string) => {
      stored = value;
    },
    forget: async () => {
      stored = null;
    },
    confirm: async () => consent,
    resolve: async (_account: string, reference: string) => {
      reads.push(reference);
      focused = false;
      return "synthetic";
    },
  };
  const scope = {
    environmentId: "env",
    projectId: "project",
    host: "office.example",
    route: "HTTPS" as const,
  };
  const login = {
    label: "Staging",
    account: "a".repeat(26),
    vault: "b".repeat(26),
    item: "c".repeat(26),
  };
  const linked = await performLocalPassword({ scope, action: { type: "link", login } }, device);
  if (linked.type !== "linked") throw new Error("test setup failed");
  expect(JSON.stringify(linked)).not.toContain(login.vault);
  const use = { scope, action: { type: "send" as const, revision: linked.revision } };
  expect((await performLocalPassword(use, device)).type).toBe("cancelled");
  expect(reads).toEqual([]);
  consent = true;
  expect((await performLocalPassword(use, device)).type).toBe("cancelled");
  expect(reads).toEqual(["op://" + login.vault + "/" + login.item + "/password"]);
  focused = true;
  const success = await performLocalPassword(use, { ...device, resolve: async () => "example" });
  expect(success).toEqual({ type: "filled", value: "example" });
  await performLocalPassword(
    { scope, action: { type: "link", login: { ...login, label: "Replacement" } } },
    device,
  );
  expect((await performLocalPassword(use, device)).type).toBe("cancelled");
  expect(reads).toHaveLength(1);
  await performLocalPassword({ scope, action: { type: "forget" } }, device);
  expect(stored).toBeNull();
});
