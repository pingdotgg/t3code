// What the server hands a workflow file as globals, so the files in `workflows` are type-checked.
import type * as api from "../apps/server/src/workflows/api.ts";

declare global {
  const T3: Omit<typeof api, "Duration" | "Effect" | "Option" | "Schedule" | "Schema">;
  const Effect: typeof api.Effect;
  const Option: typeof api.Option;
  const Schema: typeof api.Schema;
}
