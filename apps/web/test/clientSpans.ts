import * as Tracer from "effect/Tracer";

import * as ClientTracer from "~/observability/clientTracer";

export function captureClientSpans(): Disposable & { readonly spans: readonly Tracer.Span[] } {
  const spans: Tracer.Span[] = [];
  ClientTracer.setDelegate(
    Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    }),
  );
  return { spans, [Symbol.dispose]: () => ClientTracer.setDelegate(null) };
}
