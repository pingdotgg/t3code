import type * as Api from "../src/workflows/api.ts";
import { createWorkflows } from "./frame-x/workflow.ts";
import { createReader } from "./frame-x/reader.ts";

declare const T3: Omit<typeof Api, "Effect" | "Schema" | "Option" | "Duration" | "Schedule">;
declare const Effect: typeof Api.Effect;
declare const Schema: typeof Api.Schema;
declare const Option: typeof Api.Option;
declare const Duration: typeof Api.Duration;
declare const Schedule: typeof Api.Schedule;

export default createWorkflows(
  { ...T3, Effect, Schema, Option, Duration, Schedule },
  createReader(process.env.FRAME_X_READ_TOKEN ?? ""),
);
