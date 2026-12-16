import { ExtensionError } from "@t3tools/extension-api";
import { defineExtensionTool, defineServerExtension } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { extensionContracts } from "./contracts.ts";

const greeting = (name: string) => `Hello, ${name}`;

export const registerServerExtension = defineServerExtension(extensionContracts, (ctx) =>
  Effect.gen(function* () {
    yield* ctx.handle({
      "ext.example.ping": ({ name }) =>
        Effect.succeed({ greeting: greeting(name), environmentId: ctx.environmentId }),
      "ext.example.rename": ({ name }) =>
        name.trim() === ""
          ? Effect.fail(new ExtensionError({ code: "invalid_request", message: "Empty name." }))
          : ctx.settings.set("name", Schema.String, name).pipe(
              Effect.andThen(ctx.settings.get("name", Schema.String)),
              Effect.map((saved) => ({ name: Option.getOrElse(saved, () => name) })),
              Effect.mapError(
                (failure) => new ExtensionError({ code: "failed", message: failure.message }),
              ),
            ),
    });
    yield* ctx.addAgentTool(
      defineExtensionTool({
        name: "ext_example_greet",
        description: "Greets someone by name.",
        parameters: Schema.Struct({ name: Schema.String }),
        success: Schema.Struct({ greeting: Schema.String }),
        access: "read",
        handle: ({ name }) => Effect.succeed({ greeting: greeting(name) }),
      }),
    );
  }),
);
