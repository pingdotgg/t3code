import { Effect, Schedule, Schema, type Scope } from "effect"
import * as Activity from "effect/workflow/Activity"
import * as Workflow from "effect/workflow/Workflow"
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { describe, expect, it } from "tstyche"

describe("Workflow", () => {
  it("supports class extension", () => {
    class ClassWorkflow extends Workflow.make("ClassWorkflow", {
      payload: { value: Schema.Number },
      success: Schema.Number,
      idempotencyKey: ({ value }) => String(value)
    }) {}

    expect<typeof ClassWorkflow>().type.toBeAssignableTo<Workflow.Any>()
    expect(ClassWorkflow.payloadSchema).type.toBe<Schema.Struct<{ value: Schema.Number }>>()
  })

  it("accepts detached only alongside discard", () => {
    const Notify = Workflow.make("Notify", {
      payload: {},
      idempotencyKey: () => "notify"
    })

    expect(Notify.execute).type.toBeCallableWith({}, { discard: true, detached: true })
    expect(Notify.execute).type.not.toBeCallableWith({}, { detached: true })
    expect(Notify.execute).type.not.toBeCallableWith({}, { discard: false, detached: true })
  })
})

describe("Activity.retry", () => {
  it("defaults name from a bare activity and requires name for wrapped effects", () => {
    const activity = Activity.make({
      name: "CallExternalApi",
      success: Schema.String,
      error: Schema.String,
      execute: Effect.fail("unavailable")
    })
    const wrapped = activity.pipe(Workflow.withCompensation(() => Effect.void))
    const schedule = Schedule.exponential("10 minutes")

    expect(activity.pipe(Activity.retry({
      schedule,
      while: (error) => {
        expect(error).type.toBe<string>()
        return true
      }
    }))).type.toBe<Effect.Effect<string, string, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance>>()
    expect(Activity.retry(wrapped, { name: "CallExternalApi", schedule })).type.toBe<
      Effect.Effect<string, string, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | Scope.Scope>
    >()
    expect(Activity.retry({ schedule })).type.not.toBeCallableWith(wrapped)
    expect(Activity.retry).type.not.toBeCallableWith(wrapped, { schedule })
  })
})
