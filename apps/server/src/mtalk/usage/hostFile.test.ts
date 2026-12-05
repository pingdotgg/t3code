import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { readUsageHost, saveUsageHost, usageHostRecord } from "./hostFile.ts";
const repo = { accessToken: "fake-token", owner: "example", repo: "private-config" };
const choice = usageHostRecord(
  EnvironmentId.make("cedar"),
  "Cedar Mac",
  "2026-12-04T00:00:00.000Z",
);
const file = (record: unknown, sha = "first") =>
  new Response(
    JSON.stringify({
      type: "file",
      sha,
      encoding: "base64",
      content: Buffer.from(JSON.stringify(record)).toString("base64"),
    }),
  );
describe("independent usage host file", () => {
  it("reads absent, old, unknown and extended records without touching the owner file", async () => {
    for (const record of [null, { version: 2 }, { ...choice, extra: "ignored" }]) {
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValue(record === null ? new Response("", { status: 404 }) : file(record));
      expect(await readUsageHost(repo, network)).toEqual(
        record && "savedAt" in record ? choice : null,
      );
      expect(String(network.mock.calls[0]?.[0])).toMatch(/contents\/usage-host.json$/);
    }
  });
  it("writes and reads the production record, and retries a stale save once with the new SHA", async () => {
    const concurrent = usageHostRecord(
      EnvironmentId.make("birch"),
      "Birch Mac",
      "2026-12-04T00:01:00.000Z",
    );
    let stored = concurrent;
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file(choice))
      .mockResolvedValueOnce(new Response("conflict", { status: 409 }))
      .mockResolvedValueOnce(file(concurrent, "second"))
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.sha).toBe("second");
        stored = JSON.parse(Buffer.from(body.content, "base64").toString("utf8"));
        return new Response(JSON.stringify({ content: { sha: "third" } }));
      });
    const saved = await saveUsageHost(repo, choice, network);
    expect(saved).toEqual({ ...choice, savedAt: "2026-12-04T00:01:00.001Z" });
    expect(stored).toEqual(saved);
    expect(
      await readUsageHost(repo, vi.fn<typeof fetch>().mockResolvedValue(file(stored))),
    ).toEqual(saved);
    expect(network).toHaveBeenCalledTimes(4);
  });
  it("leaves the stored choice unchanged on failed save and does not retry non-conflicts", async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file(choice))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await expect(
      saveUsageHost(repo, usageHostRecord(null, null, choice.savedAt), network),
    ).rejects.toMatchObject({ status: 401 });
    expect(network).toHaveBeenCalledTimes(2);
    expect(
      await readUsageHost(repo, vi.fn<typeof fetch>().mockResolvedValue(file(choice))),
    ).toEqual(choice);
  });
  it("stops after a second stale response", async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file(choice))
      .mockResolvedValueOnce(new Response("", { status: 409 }))
      .mockResolvedValueOnce(file(choice, "second"))
      .mockResolvedValueOnce(new Response("", { status: 409 }));
    await expect(saveUsageHost(repo, choice, network)).rejects.toMatchObject({ status: 409 });
    expect(network).toHaveBeenCalledTimes(4);
  });
});

it.each([null, EnvironmentId.make("birch")])(
  "can replace a hand-edited invalid savedAt on set or clear: %s",
  async (environmentId) => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(file({ ...choice, savedAt: "invalid" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: { sha: "new" } })));
    const saved = await saveUsageHost(
      repo,
      usageHostRecord(environmentId, environmentId ? "Birch Mac" : null, choice.savedAt),
      network,
    );
    expect(saved.environmentId).toBe(environmentId);
    expect(Number.isFinite(Date.parse(saved.savedAt))).toBe(true);
  },
);
