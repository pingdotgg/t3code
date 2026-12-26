import { describe, expect, it } from "vite-plus/test";
import type { RootStackNavigation } from "../../lib/root-stack-reset";
import { openSettings } from "../settings/settings-navigation";
import { createDeferredNavigation, threadSelectionDeferral } from "./deferred-navigation";

describe("workspace mutation navigation", () => {
  it("keeps only the latest selection until all checkouts settle", async () => {
    const navigation = createDeferredNavigation();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const selected: string[] = [];
    navigation.waitFor(first.promise);
    navigation.waitFor(second.promise);
    navigation.run(() => selected.push("old draft"));
    navigation.run(() => selected.push("latest draft"));
    first.resolve();
    await first.promise;
    expect(selected).toEqual([]);
    second.resolve();
    await second.promise;
    expect(selected).toEqual(["latest draft"]);
    navigation.run(() => selected.push("thread"));
    expect(selected).toEqual(["latest draft", "thread"]);
  });

  it("releases selection after a failed checkout", async () => {
    const navigation = createDeferredNavigation();
    const checkout = Promise.withResolvers<void>();
    let selected = false;
    navigation.waitFor(checkout.promise);
    navigation.run(() => {
      selected = true;
    });
    checkout.reject(new Error("Checkout failed"));
    await checkout.promise.catch(() => undefined);
    expect(selected).toBe(true);
  });

  // regression: #57773 a Settings page tapped while native Back popped another opened with no Back
  it("opens a Settings page tapped during native Back only after the pop ends", async () => {
    const opened: string[] = [];
    const navigation = {
      dispatch: ({ payload }) => void opened.push(payload?.routes.at(-1)?.name ?? ""),
      getParent: () => undefined,
      getState: () => ({ key: "root", index: 0, routes: [{ key: "home", name: "Home" }] }) as never,
    } satisfies RootStackNavigation;
    threadSelectionDeferral.hold(true);
    openSettings(navigation, "SettingsThreadRows");
    expect(opened).toEqual([]);
    threadSelectionDeferral.hold(false);
    await Promise.resolve();
    expect(opened).toEqual(["SettingsThreadRows"]);
  });
});
