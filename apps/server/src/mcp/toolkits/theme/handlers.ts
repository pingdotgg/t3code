import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { THEME_GUIDE } from "@t3tools/shared/themeCss";
import { MOBILE_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import * as EnvironmentTheme from "../../../environmentTheme.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { ThemeToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ThemeToolkit, {
  t3_theme_read: McpToolAccess.reads(({ themeId }) =>
    Effect.gen(function* () {
      const themes = yield* EnvironmentTheme.EnvironmentThemeService;
      const {
        current,
        themesDir,
        themes: published,
        theme,
      } = yield* themes.read(themeId).pipe(
        Effect.catchTags({
          EnvironmentThemeRefusedError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          ServerSettingsError: () => Effect.fail(unavailable()),
        }),
      );
      return {
        current,
        builtIn: MOBILE_THEME_IDS,
        published: published.map(({ id, name, css, background }) => ({
          id,
          name,
          hasCss: Boolean(css),
          hasBackground: background !== undefined,
        })),
        ...(theme === undefined ? {} : { theme: Struct.omit(theme, ["id", "background"]) }),
        themesDir,
        guide: THEME_GUIDE,
      };
    }),
  ),
  t3_theme_set: McpToolAccess.writesEnvironment(({ themeId, theme, appearance }, check) =>
    Effect.gen(function* () {
      const input =
        themeId !== undefined
          ? { themeId, theme, appearance }
          : theme === undefined && appearance !== undefined
            ? { appearance }
            : undefined;
      if (input === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.",
        });
      }
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const themes = yield* EnvironmentTheme.EnvironmentThemeService;
      const set = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        // The tool cannot carry syntax colors, so an update keeps the ones already published.
        const syntax =
          theme === undefined
            ? undefined
            : (yield* themes.current).find(({ id }) => id === themeId)?.syntax;
        yield* themes
          .apply(
            syntax !== undefined && "theme" in input && input.theme !== undefined
              ? { ...input, theme: { ...input.theme, syntax } }
              : input,
          )
          .pipe(
            Effect.catchTags({
              EnvironmentThemeRefusedError: (error) =>
                Effect.fail(
                  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
                ),
              EnvironmentThemeNotSelectedError: () => Effect.fail(unavailable()),
            }),
          );
        return {
          ...(themeId === undefined ? {} : { themeId }),
          ...(appearance === undefined ? {} : { appearance }),
          published: theme !== undefined,
        };
      });
      return yield* scope.thread === undefined
        ? set
        : executor.withLock(scope.thread.threadId, set);
    }),
  ),
});
