import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { createOpenRouterSignIn } from "./openRouterSignIn.ts";

function signIn() {
  const answer = Promise.withResolvers<{ status: "signed-in" }>();
  const onSignedIn = vi.fn();
  const status = vi.fn(() => answer.promise);
  const flow = createOpenRouterSignIn();
  flow.setHost({
    start: async () => ({ authorizationUrl: "https://openrouter", state: "s", pasteCode: false }),
    status,
    finish: async () => {},
    openUrl: async () => true,
    onSignedIn,
    resolve: mSource,
  });
  return { flow, status, onSignedIn, answer };
}

it("finishes a sign-in once, however often it is asked about", async () => {
  const { flow, status, onSignedIn, answer } = signIn();
  await flow.start();
  const checks = [flow.check(), flow.check()];
  answer.resolve({ status: "signed-in" });
  await Promise.all(checks);
  await flow.check();
  expect(status).toHaveBeenCalledTimes(1);
  expect(onSignedIn).toHaveBeenCalledTimes(1);
});

it("ignores a sign-in whose page was left", async () => {
  const { flow, onSignedIn, answer } = signIn();
  await flow.start();
  const check = flow.check();
  flow.leave();
  answer.resolve({ status: "signed-in" });
  await check;
  expect(onSignedIn).not.toHaveBeenCalled();
});
