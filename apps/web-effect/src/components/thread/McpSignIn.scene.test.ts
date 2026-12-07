import {
  AuthProvidersManageScope,
  EnvironmentId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import * as Toast from "../../ui/Toast.ts";
import { CompleteSignIn, McpSignIn, McpSignInMessage, StartSignIn } from "./McpSignIn.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const noticeAt = 1_000;
const signIn = { server: "linear", threadId, providerThreadId };

const props = {
  ...signIn,
  noticeAt,
  requested: true,
  environmentId,
  readOnly: false,
};

const grants = { authenticated: true, scopes: [AuthProvidersManageScope], failed: false };
const gateway = {
  enabled: true,
  servers: [
    {
      name: "linear",
      summary: "https://mcp.linear.app/mcp",
      icon: "data:image/png;base64,AA==",
      signIn: "signed-out" as const,
    },
  ],
};

describe("McpSignIn", () => {
  it.effect(
    "a server an agent just added asks for its sign-in in a card, then settles into a row",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(McpSignIn, props);
        s.loaded("grants", grants)
          .loaded("gateway", gateway)
          .loaded("signedInAt", null)
          .expect(Locator.text("Sign in to linear"))
          .toExist()
          .expect(Locator.text("https://mcp.linear.app/mcp"))
          .toExist()
          .expect(
            Locator.text(
              "The agent needs this sign-in to use the server. You'll finish it in your browser.",
            ),
          )
          .toExist()
          .click(HtmlLocator.role("button", { name: "Sign in" }))
          .expectExact(StartSignIn.make({ ...signIn, attempt: 1 }))
          .expect(Locator.text("Starting the sign-in…"))
          .toExist()
          .resolve(
            StartSignIn,
            McpSignInMessage.Started({ attempt: 1, url: "https://auth.example/authorize" }),
          )
          .type(
            HtmlLocator.role("textbox", { name: "Address of the page your browser opened" }),
            " http://127.0.0.1:4000/callback?code=1 ",
          )
          .click(HtmlLocator.role("button", { name: "Finish sign-in" }))
          .expectExact(
            CompleteSignIn.make({
              ...signIn,
              attempt: 1,
              callbackUrl: "http://127.0.0.1:4000/callback?code=1",
            }),
          )
          .resolve(CompleteSignIn, McpSignInMessage.Finished({ attempt: 1 }))
          .sent(
            Toast.Owner,
            Toast.add({
              id: "mcp-sign-in:linear",
              variant: "success",
              title: "Signed in to linear",
            }),
          )
          .loaded("signedInAt", noticeAt + 1)
          .expect(Locator.text("Signed in to linear"))
          .toExist()
          .expect(HtmlLocator.role("button", { name: "Sign in" }))
          .toHaveCount(0);
      }),
  );

  it.effect("without the providers permission the card is a row that says where to sign in", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(McpSignIn, props);
      s.loaded("grants", { ...grants, scopes: [] })
        .loaded("gateway", gateway)
        .loaded("signedInAt", null)
        .expect(Locator.text("linear needs a sign-in in T3 Code"))
        .toExist();
    }),
  );

  it.effect(
    "a sign-in T3 holds through the gateway counts, though this thread's is older than the notice",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(McpSignIn, props);
        s.loaded("grants", grants)
          .loaded("signedInAt", noticeAt - 1)
          .loaded("gateway", {
            ...gateway,
            servers: gateway.servers.map((server) => ({
              ...server,
              signIn: "signed-in" as const,
            })),
          })
          .expect(Locator.text("Signed in to linear"))
          .toExist();
      }),
  );
});
