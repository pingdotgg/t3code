import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type AutomationFailure, PageEngine } from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import * as PageEngineDom from "./PageEngineDom.ts";
import type { WebExtensionApi } from "./WebExtension.ts";

const NOT_SENT =
  /^(?:The browser's debugger could not attach to the tab: (?:Cannot access a chrome-extension:|Debugger is not attached|Detached)|debugger \S+ failed: (?:Cannot access a chrome-extension:|Debugger is not attached))/;
const CUT_OFF = /^debugger \S+ failed: Detached while handling command/;
const INPUT_CUT_OFF = /^debugger Input\.\w+ failed: Detached while handling command/;

export const layer = (
  api: WebExtensionApi,
  debuggerApi: NonNullable<WebExtensionApi["debugger"]>,
) =>
  Layer.effect(
    PageEngine,
    Effect.gen(function* () {
      const cdp = yield* PageEngine;
      const scripted = Context.get(
        yield* Layer.build(PageEngineDom.layer(api, "MAIN")),
        PageEngine,
      );
      const isUnsent = ({ message }: AutomationFailure) => NOT_SENT.test(message);
      const isLost = ({ message }: AutomationFailure) =>
        NOT_SENT.test(message) || CUT_OFF.test(message);
      const input = (
        viaDebugger: Effect.Effect<void, AutomationFailure>,
        viaScript: Effect.Effect<void, AutomationFailure>,
      ) =>
        viaDebugger.pipe(
          Effect.catchIf(isLost, ({ message }) =>
            INPUT_CUT_OFF.test(message) ? Effect.void : viaScript,
          ),
        );
      return PageEngine.of({
        ...cdp,
        run: Effect.fnUntraced(function* (page, command) {
          const once = command.kind === "scroll" || command.kind === "select";
          return yield* cdp
            .run(page, command)
            .pipe(Effect.catchIf(once ? isUnsent : isLost, () => scripted.run(page, command)));
        }),
        evaluate: Effect.fnUntraced(function* (page, expression, awaitPromise) {
          return yield* cdp
            .evaluate(page, expression, awaitPromise)
            .pipe(
              Effect.catchIf(isUnsent, () => scripted.evaluate(page, expression, awaitPromise)),
            );
        }),
        pointer: Effect.fnUntraced(function* (page, pointer) {
          yield* input(cdp.pointer(page, pointer), scripted.pointer(page, pointer));
        }),
        insertText: Effect.fnUntraced(function* (page, text) {
          yield* input(cdp.insertText(page, text), scripted.insertText(page, text));
        }),
        press: Effect.fnUntraced(function* (page, key, modifiers) {
          yield* input(cdp.press(page, key, modifiers), scripted.press(page, key, modifiers));
        }),
      });
    }),
  ).pipe(Layer.provide(PageEngineCdp.layer(api, debuggerApi)));
