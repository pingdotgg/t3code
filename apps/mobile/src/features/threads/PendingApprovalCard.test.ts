import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react-native";
import { expect, it, vi } from "vite-plus/test";
import {
  approvalActions,
  submitApproval,
} from "../../../../mobile-nitro/src/features/thread/approvalCard";

const access = { canOperate: true, canRememberApproval: false, responding: false };
const requestId = RuntimeRequestId.make("approval");

it("blocks taps on stale, read-only and already responding approvals", async () => {
  const live = { responseCapability: "live" } as const;
  const send = vi.fn(async () => {});
  for (const actions of [
    approvalActions({ responseCapability: "not_resumable" }, access, mSource),
    approvalActions(live, { ...access, canOperate: false }, mSource),
    approvalActions(live, { ...access, responding: true }, mSource),
  ]) {
    await submitApproval({ current: null }, requestId, actions.disabled, send);
  }
  expect(send).not.toHaveBeenCalled();
});

it("blocks a second decision before native buttons disable and allows retry after failure", async () => {
  const { rows, disabled } = approvalActions({ responseCapability: "live" }, access, mSource);
  expect(rows.map((row) => row.map((action) => action.decision))).toEqual([
    ["accept", "decline"],
    ["acceptForSession"],
  ]);
  const submitting = { current: null };
  const pending = Promise.withResolvers<void>();
  const retry = vi.fn(async () => {});
  const first = submitApproval(submitting, requestId, disabled, () => pending.promise);
  await submitApproval(submitting, requestId, disabled, retry);
  expect(retry).not.toHaveBeenCalled();
  pending.reject(new Error("offline"));
  await expect(first).rejects.toThrow("offline");
  await submitApproval(submitting, requestId, disabled, retry);
  expect(retry).toHaveBeenCalledOnce();
});
