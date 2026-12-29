import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * apps/web useResizableWidth's stored width: a bare width, or one dragged past the soft cap with
 * how far past it. Read as the width; a width is written bare, which apps/web reads too.
 */
export const StoredPanelWidth = Schema.Union([
  Schema.Finite,
  Schema.Struct({ width: Schema.Finite, overshoot: Schema.Finite }),
]).pipe(
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform({
      decode: (stored) => (typeof stored === "number" ? stored : stored.width),
      encode: (width) => width,
    }),
  ),
);
