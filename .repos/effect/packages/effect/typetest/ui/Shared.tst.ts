import { Layer, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Scene } from "effect/ui/testing"
import { describe, expect, it } from "tstyche"

const TipsMessage = UiSchema.TaggedEnum({
  Enter: { id: Schema.String },
  Elapsed: {}
})

const TipsProvider = Component.define({
  name: "TipsProvider",
  props: Schema.Struct({ delay: Schema.optional(Schema.Number) }),
  model: Schema.Struct({ open: Schema.NullOr(Schema.String) }),
  message: TipsMessage,
  shares: { value: ({ model }) => ({ open: model.open }), receives: ["Enter"] }
}).make({
  init: () => ({ open: null }),
  update: ($) => $.model
})

// Not an owner: it shares nothing.
const Plain = Component.define({
  name: "Plain",
  model: Schema.Null,
  message: TipsMessage
}).make({
  init: () => null,
  update: ($) => $.model,
  parts: () => ({})
})

const TipMessage = UiSchema.TaggedEnum({ Enter: { id: Schema.String } })

const Tip = Html.component({
  name: "Tip",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Null,
  message: TipMessage,
  reads: { provider: TipsProvider }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    expect(h.reads.provider).type.toBe<{ open: string | null }>()
    return h.span()
  }
})

// Sends to the owner with no `reads` declaration.
const Sender = Component.define({
  name: "Sender",
  model: Schema.Null,
  message: TipMessage
}).make({
  init: () => null,
  update: ($, message) => $.send(TipsProvider, message),
  view: (h) => h.el("p")
})

type TipsShared = Component.Shared<"TipsProvider">

describe("shared state", () => {
  it("names an owner's requirement, which the owner itself doesn't carry", () => {
    expect<Component.Shared.Of<typeof TipsProvider>>().type.toBe<TipsShared>()
    expect<Component.Requirements<typeof TipsProvider>>().type.toBe<never>()
    // Owners and other headless components alike.
    expect(TipsProvider).type.toBeAssignableTo<Component.Headless.Any>()
    expect(Plain).type.toBeAssignableTo<Component.Headless.Any>()
  })

  it("puts the owner's requirement in a reader's and a sender's R", () => {
    expect<Component.Requirements<typeof Tip>>().type.toBe<TipsShared>()
    expect<Component.Requirements<typeof Sender>>().type.toBe<TipsShared>()
  })

  it("removes the requirement in the owner's closure only, and never with provide", () => {
    const def = Html.component({
      name: "Host",
      model: Schema.Null,
      message: TipMessage
    })
    const Inside = def.make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        TipsProvider(h, {
          key: "tips",
          view: (parts) => {
            expect(parts).type.toBe<{}>()
            return Tip(h, { key: "a", props: { id: "a" } })
          }
        })
    })
    const Outside = def.make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => Tip(h, { key: "a", props: { id: "a" } })
    })
    expect<Component.Requirements<typeof Inside>>().type.toBe<never>()
    expect<Component.Requirements<typeof Outside>>().type.toBe<TipsShared>()
    const provided = Component.provide(
      Tip,
      Layer.empty as unknown as Layer.Layer<TipsShared>
    )
    expect<Component.Requirements<typeof provided>>().type.toBe<TipsShared>()
  })

  it("types $.reads in update by the entries of reads, undefined for an optional owner", () => {
    const def = Component.define({
      name: "Reads",
      model: Schema.Null,
      message: TipMessage,
      reads: {
        provider: TipsProvider,
        maybe: { owner: TipsProvider, optional: true }
      }
    })
    def.update(($) => {
      expect($.reads).type.toBe<{
        readonly provider: { open: string | null }
        readonly maybe: { open: string | null } | undefined
      }>()
      return $.model
    })
    def.update("Enter", ($) => {
      expect($.reads.maybe).type.toBe<{ open: string | null } | undefined>()
      return $.model
    })
  })

  it("takes undefined from a read's onChange as no message", () => {
    Component.define({
      name: "Reader",
      model: Schema.Null,
      message: TipMessage,
      reads: {
        provider: {
          owner: TipsProvider,
          onChange: ({ open }) => open === null ? undefined : TipMessage.Enter({ id: open })
        }
      }
    })
  })

  it("checks the schema of shares against its value", () => {
    const options = {
      name: "Owner",
      model: Schema.Struct({ n: Schema.Number }),
      message: TipMessage
    }
    expect(Component.define).type.toBeCallableWith({
      ...options,
      shares: {
        value: ({ model }: { readonly model: { readonly n: number } }) => model.n,
        schema: Schema.Number
      }
    })
    expect(Component.define).type.not.toBeCallableWith({
      ...options,
      shares: {
        value: ({ model }: { readonly model: { readonly n: number } }) => model.n,
        schema: Schema.String
      }
    })
  })

  it("checks a send against the owner's receives", () => {
    Component.define({
      name: "S",
      model: Schema.Null,
      message: TipMessage
    }).update(($) => {
      expect($.send(TipsProvider, { _tag: "Enter", id: "a" })).type.not
        .toRaiseError()
      expect($.send).type.not.toBeCallableWith(TipsProvider, {
        _tag: "Elapsed"
      })
      expect($.send).type.not.toBeCallableWith(Plain, {
        _tag: "Enter",
        id: "a"
      })
      return $.model
    })
  })

  it("rejects an owner that isn't headless, and a component in reads that isn't an owner", () => {
    const options = {
      init: () => null,
      update: ($: { readonly model: null }) => $.model,
      view: (h: any) => h.el("p")
    }
    const NotOwner = Component.define({
      name: "NotOwner",
      model: Schema.Null,
      message: TipMessage
    })
    expect(NotOwner.make).type.toBeCallableWith(options)
    const DrawnProvider = Component.define({
      name: "DrawnProvider",
      model: Schema.Null,
      message: TipMessage,
      shares: () => 1
    })
    expect(DrawnProvider.make).type.not.toBeCallableWith(options)
    expect(Component.define).type.not.toBeCallableWith({
      name: "Bad",
      model: Schema.Null,
      message: TipMessage,
      reads: { plain: Plain }
    })
  })

  it("checks a scene's shared values against their owner", () => {
    const steps = Scene.start(Tip, { id: "a" })
    expect(steps.shared(TipsProvider, { open: "a" })).type.not.toRaiseError()
    expect(steps.given(null, {}, [[TipsProvider, { open: "a" }]])).type.not
      .toRaiseError()
    expect(steps.shared).type.not.toBeCallableWith(TipsProvider, { open: 1 })
    expect(steps.shared).type.not.toBeCallableWith(Plain, null)
    expect(steps.given).type.not.toBeCallableWith(null, {}, [[TipsProvider, {
      open: 1
    }]])
  })

  it("takes an owner as a scene's component", () => {
    expect(
      Scene.make(TipsProvider, {}, { elements: Html, view: (_, h) => h.span() })
    ).type.not.toRaiseError()
  })

  it("allows omitting parts when shares is defined, and rejects omitting both view and parts otherwise", () => {
    expect<Component.Headless.Parts<typeof TipsProvider>>().type.toBe<{}>()

    const handlers = {
      init: () => null,
      update: ($: { readonly model: null }) => $.model
    }
    const PlainDef = Component.define({
      name: "PlainDef",
      model: Schema.Null,
      message: TipMessage
    })
    expect(PlainDef.make).type.not.toBeCallableWith(handlers)

    const SlottedProvider = Component.define({
      name: "SlottedProvider",
      model: Schema.Null,
      message: TipMessage,
      slots: ["body"],
      shares: () => 1
    })
    expect(SlottedProvider.make).type.not.toBeCallableWith(handlers)

    const enabled = Math.random() > 0.5
    const OwnerDef = Component.define({
      name: "OwnerDef",
      model: Schema.Null,
      message: TipMessage,
      shares: () => 1
    })
    expect(OwnerDef.make).type.not.toBeCallableWith({
      ...handlers,
      parts: enabled ? () => ({ label: "ok" }) : undefined
    })
    // @ts-expect-error Property 'parts' is missing
    OwnerDef.make<{ label: string }>(handlers)
  })

  it("checks an owner against the shared key it adopts", () => {
    const TipsValue = Schema.Struct({ open: Schema.NullOr(Schema.String) })
    const Key = Component.sharedKey({
      name: "KeyedTips",
      schema: TipsValue,
      message: TipsMessage,
      receives: ["Enter"],
      reports: Schema.Boolean
    })
    const valid = {
      name: "KeyedTips" as const,
      model: Schema.Null,
      message: TipsMessage,
      shares: {
        key: Key,
        value: (): typeof TipsValue.Type => ({ open: null }),
        schema: TipsValue,
        receives: ["Enter"] as const,
        collects: {
          schema: Schema.Boolean,
          onChange: () => TipsMessage.Elapsed()
        }
      }
    }
    expect(Component.define).type.toBeCallableWith(valid)
    expect(Component.define).type.not.toBeCallableWith({
      ...valid,
      name: "WrongName" as const
    })
    expect(Component.define).type.not.toBeCallableWith({
      ...valid,
      shares: {
        ...valid.shares,
        value: (): { readonly open: number } => ({ open: 1 }),
        schema: Schema.Struct({ open: Schema.Number })
      }
    })
    expect(Component.define).type.not.toBeCallableWith({
      ...valid,
      shares: {
        ...valid.shares,
        receives: ["Elapsed"] as const
      }
    })
    expect(Component.define).type.not.toBeCallableWith({
      ...valid,
      shares: {
        key: Key,
        value: valid.shares.value,
        schema: TipsValue,
        receives: ["Enter"] as const
      }
    })
  })

  it("takes a message codec for a shared key with receives, and none without", () => {
    const maybeMessage = TipsMessage as typeof TipsMessage | undefined
    expect(Component.sharedKey).type.toBeCallableWith({
      name: "Bar",
      schema: Schema.Boolean
    })
    expect(Component.sharedKey).type.not.toBeCallableWith({
      name: "Bar",
      schema: Schema.Boolean,
      receives: ["Enter"]
    })
    expect(Component.sharedKey).type.not.toBeCallableWith({
      name: "Bar",
      schema: Schema.Boolean,
      message: maybeMessage,
      receives: ["Enter"]
    })
    // Options passed through a variable take no overload that drops what they hold.
    const options = {
      name: "Bar",
      schema: Schema.Boolean,
      message: TipsMessage,
      receives: ["Enter"]
    } as const
    const key = Component.sharedKey(options)
    expect<Component.Shared.Receives<typeof key>>().type.toBe<
      Extract<typeof TipsMessage.Type, { readonly _tag: "Enter" }>
    >()
    const missingTags = {
      name: "Bar",
      schema: Schema.Boolean,
      message: TipsMessage
    }
    expect(Component.sharedKey).type.not.toBeCallableWith(missingTags)
  })

  it("drops a send to an optional owner whether it names the owner or its key", () => {
    const BarKey = Component.sharedKey({
      name: "Bar",
      schema: Schema.Null,
      message: TipsMessage,
      receives: ["Enter"]
    })
    const Bar = Component.define({
      name: "Bar",
      model: Schema.Null,
      message: TipsMessage,
      shares: {
        key: BarKey,
        value: () => null,
        schema: Schema.Null,
        receives: ["Enter"]
      }
    }).make({ init: () => null, update: ($) => $.model })
    // Same name and types, but adopts no key.
    const OtherBar = Component.define({
      name: "Bar",
      model: Schema.Null,
      message: TipsMessage,
      shares: {
        value: () => null,
        schema: Schema.Null,
        receives: ["Enter"]
      }
    }).make({ init: () => null, update: ($) => $.model })
    const enter = TipsMessage.Enter({ id: "a" })
    const byKeySendsOwner = Component.define({
      name: "Reader",
      model: Schema.Null,
      message: TipsMessage,
      reads: { bar: { owner: BarKey, optional: true } }
    }).make({
      init: () => null,
      update: ($) => $.send(Bar, enter),
      parts: () => ({})
    })
    const byOwnerSendsKey = Component.define({
      name: "Reader",
      model: Schema.Null,
      message: TipsMessage,
      reads: { bar: { owner: Bar, optional: true } }
    }).make({
      init: () => null,
      update: ($) => $.send(BarKey, enter),
      parts: () => ({})
    })
    const byKeySendsOther = Component.define({
      name: "Reader",
      model: Schema.Null,
      message: TipsMessage,
      reads: { bar: { owner: BarKey, optional: true } }
    }).make({
      init: () => null,
      update: ($) => $.send(OtherBar, enter),
      parts: () => ({})
    })
    expect<Component.Headless.Requirements<typeof byKeySendsOwner>>().type
      .toBe<never>()
    expect<Component.Headless.Requirements<typeof byOwnerSendsKey>>().type
      .toBe<never>()
    expect<Component.Headless.Requirements<typeof byKeySendsOther>>().type
      .toBe<Component.Shared<"Bar">>()
  })
})

describe("a component that reads its own kind", () => {
  const NestMessage = UiSchema.TaggedEnum({
    ChangedBelow: { open: Schema.Number },
    ChangedAbove: {}
  })

  it("reads its own shares and reports its own collects, with no requirement", () => {
    const NestDef = Component.define({
      name: "Nest",
      props: Schema.Struct({ open: Schema.Boolean }),
      model: Schema.Number,
      message: NestMessage,
      shares: {
        value: ({ props }) => ({ open: props.open }),
        collects: {
          schema: Schema.Number,
          onChange: (counts) => NestMessage.ChangedBelow({ open: counts.length })
        }
      },
      reads: {
        parent: {
          owner: "self",
          optional: true,
          report: (below, props) => {
            expect(below).type.toBe<number>()
            return props.open ? below + 1 : 0
          },
          onChange: (value) => {
            expect(value).type.toBe<{ open: boolean }>()
            return NestMessage.ChangedAbove()
          }
        }
      }
    })
    expect(NestDef.reads!.parent.report).type.toBe<
      (below: number, props: { readonly open: boolean }) => number
    >()
    expect(NestDef.reads!.parent.onChange).type.toBeAssignableTo<
      (value: { open: boolean }) => { readonly _tag: "ChangedAbove" }
    >()
    const Nest = NestDef.make({
      init: () => 0,
      update: ($) => $.model,
      parts: (p) => {
        expect(p.reads.parent).type.toBe<{ open: boolean } | undefined>()
        return {}
      }
    })
    expect<Component.Requirements<typeof Nest>>().type.toBe<never>()
  })

  it("reads the owners above it in shares, with a schema or an annotated return for its own kind", () => {
    const Lock = Schema.Struct({ disabled: Schema.Boolean })
    const above = Component.define({
      name: "Above",
      model: Schema.Null,
      message: NestMessage,
      shares: ({ reads }) => {
        expect(reads.tips).type.toBe<{ open: string | null }>()
        expect(reads.maybe).type.toBe<{ open: string | null } | undefined>()
        return reads.tips.open
      },
      reads: {
        tips: TipsProvider,
        maybe: { owner: TipsProvider, optional: true }
      }
    })
    expect(above.reads!.tips).type.toBe<typeof TipsProvider>()
    expect(above.reads!.maybe).type.toBe<{
      owner: typeof TipsProvider
      optional: true
    }>()
    Component.define({
      name: "Schema",
      props: Schema.Struct({ disabled: Schema.Boolean }),
      model: Schema.Null,
      message: NestMessage,
      reads: { parent: { owner: "self", optional: true } },
      shares: {
        value: ({ model, props, reads }) => {
          expect(model).type.toBe<null>()
          expect(props).type.toBe<{ readonly disabled: boolean }>()
          expect(reads.parent).type.toBe<
            { readonly disabled: boolean } | undefined
          >()
          return { disabled: props.disabled || reads.parent?.disabled === true }
        },
        schema: Lock
      }
    })
    Component.define({
      name: "Annotated",
      model: Schema.Null,
      message: NestMessage,
      shares: ({ reads }): { disabled: boolean } => {
        expect(reads.parent).type.toBe<{ disabled: boolean } | undefined>()
        return { disabled: reads.parent?.disabled === true }
      },
      reads: { parent: { owner: "self", optional: true } }
    })
    Component.define({
      name: "Neither",
      model: Schema.Null,
      message: NestMessage,
      shares: ({ reads }) => ({
        // @ts-expect-error Give shares a schema, or annotate what value returns, to read its own kind in it
        disabled: reads.parent?.disabled === true
      }),
      reads: { parent: { owner: "self", optional: true } }
    })
  })

  it("rejects a read of its own kind that isn't optional, reports what it doesn't collect, or shares nothing", () => {
    expect(Component.define).type.not.toBeCallableWith({
      name: "Required",
      model: Schema.Null,
      message: NestMessage,
      shares: () => ({ open: true }),
      reads: { parent: { owner: "self" as const } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Uncollected",
      model: Schema.Null,
      message: NestMessage,
      shares: () => ({ open: true }),
      reads: {
        parent: {
          owner: "self" as const,
          optional: true as const,
          report: () => 1
        }
      }
    })
    const Bare = Component.define({
      name: "Bare",
      model: Schema.Null,
      message: NestMessage,
      reads: { parent: { owner: "self", optional: true } }
    })
    expect(Bare.make).type.not.toBeCallableWith({
      init: () => null,
      update: ($: { readonly model: null }) => $.model,
      parts: () => ({})
    })
  })
})
