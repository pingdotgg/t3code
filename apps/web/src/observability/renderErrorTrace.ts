import * as Effect from "effect/Effect";
import type { ErrorInfo } from "react";

import * as ClientTracer from "./clientTracer";

export function traceRenderError(spanName: string, error: unknown, info: ErrorInfo): void {
  Effect.runSyncExit(
    Effect.die(error).pipe(
      Effect.withSpan(spanName, {
        attributes: { "react.component_stack": info.componentStack ?? "" },
      }),
      Effect.provide(ClientTracer.layer),
    ),
  );
}
