/**
 * Features are components a parent refers to by service instead of by value,
 * so the implementation can be swapped with a Layer.
 *
 * A feature service holds the contract: the Props and Events Schemas. Model
 * and Message belong to the implementation. The app provides an implementation
 * with `Todos.toLayer(TodoList)`, and a test or storybook provides a fake with
 * `Todos.toLayer(FakeTodos)`. A parent renders it with `Todos.render(h, ...)` and
 * requires `Todos` only: the implementation's requirements are closed where
 * the feature's Layer is built.
 *
 * **Example** (Declaring a feature and providing an implementation)
 *
 * ```ts import.meta.vitest
 * import { Component, Feature, UiSchema } from "effect/ui"
 * import { Schema } from "effect"
 *
 * const TodosProps = Schema.Struct({ filter: Schema.Literals(["all", "open"]) })
 * const TodosEvents = UiSchema.TaggedEnum({ Counted: { open: Schema.Number } })
 *
 * class Todos extends Feature.Service<Todos>()("Todos", { props: TodosProps, events: TodosEvents }) {}
 *
 * const TodoList = Component.define({
 *   name: "TodoList",
 *   props: TodosProps,
 *   model: Schema.Struct({}),
 *   message: Schema.Never,
 *   events: TodosEvents
 * }).make({
 *   init: () => ({}),
 *   update: ($) => $.model,
 *   view: (h) => h.el("ul")
 * })
 *
 * // The app picks the implementation. A test provides a fake the same way.
 * const TodosLive = Todos.toLayer(TodoList)
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Context from "../Context.ts"
import * as Effect from "../Effect.ts"
import * as Layer from "../Layer.ts"
import * as Predicate from "../Predicate.ts"
import type * as AsyncResult from "../reactivity/AsyncResult.ts"
import * as Schema from "../Schema.ts"
import * as Scope from "../Scope.ts"
import type * as Component from "./Component.ts"
import * as child from "./internal/child.ts"
import type * as View from "./View.ts"

/**
 * Identifies a feature service.
 *
 * @stability unstable
 * @category type ids
 * @since 4.2.0
 */
export const TypeId = "~effect/ui/Feature" as const

/**
 * Identifies a feature service.
 *
 * @stability unstable
 * @category type ids
 * @since 4.2.0
 */
export type TypeId = typeof TypeId

/**
 * The value behind a feature service: a closed component.
 *
 * **Details**
 *
 * `context` is the Context the feature's Layer was built with, minus `Scope`,
 * which closes the implementation's requirements. It isn't an instance, so
 * Layer memoisation is harmless and every child still gets its own instance,
 * Model and Scope.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Implementation<in out Props, out Events> {
  readonly component: Component.Mountable<Props, Events>
  readonly context: Context.Context<never>
}

/**
 * A feature service class, as returned by `Service`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Service<in out Self, in out Props, in out Events>
  extends Context.Key<Self, Implementation<Props, Events>>
{
  readonly [TypeId]: { readonly name: string }
  /** The Props Schema. The log encodes a feature's props with it, whatever the implementation. */
  readonly props: Schema.Codec<Props, any>
  /** The Events Schema. */
  readonly events: Schema.Codec<Events, any>
  /**
   * Declares a child of this feature in a parent's view, from the parent's
   * `h`. The parent requires the service only. `fallback` is required: the
   * service may be building (`Initial`) or failed (`Failure`).
   */
  // A method, so `Feature.Any` takes every feature, as for `toLayer`.
  render<Msg, RF = never>(
    h: View.HelperBase<Msg, unknown>,
    options: View.Child.Options<Props, Events, NoInfer<Msg>> & {
      readonly fallback: (
        result:
          | AsyncResult.Initial<never, unknown>
          | AsyncResult.Failure<never, unknown>
      ) => View.Content<NoInfer<Msg>, RF>
      /** A feature takes no slots: its implementation may not declare them, and its parent can't see. */
      readonly slots?: never
    }
  ): View.Child<Msg, Self | NoInfer<RF>>
  /**
   * Provides this feature with `component`. The Layer requires whatever the
   * component requires, and closes it where the Layer is built.
   */
  // A method, so `Feature.Any` takes every feature, including one without
  // events, whose `Events` is `never`: `any` doesn't stand in for `never`
  // in a strictly checked parameter.
  toLayer<R>(
    component: Component.Mountable<Props, Events, R>
  ): Layer.Layer<Self, never, R>
}

/**
 * Any feature service.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Any = Service<any, any, any>

/**
 * Returns `true` if `u` is a feature service.
 *
 * @stability unstable
 * @category guards
 * @since 4.2.0
 */
export const isService = (u: unknown): u is Any => Predicate.hasProperty(u, TypeId)

/**
 * Declares a feature service from its Props and Events Schemas.
 *
 * **When to use**
 *
 * Use when a piece of UI should be swappable: the app provides the live
 * implementation and a test provides a fake. To load a component from a
 * chunk of its own, use `Component.lazy`.
 *
 * **Details**
 *
 * The class is a `Context.Service` with `props`, `events`, `render` and
 * `toLayer`. `name` is also the path segment of every instance of the
 * feature, so paths don't change when the implementation does. `toLayer(C)`
 * doesn't compile if `C`'s props or events don't fit the contract.
 *
 * **Example** (A feature with a fake for tests)
 *
 * ```ts import.meta.vitest
 * import { Component, Feature } from "effect/ui"
 * import { Schema } from "effect"
 *
 * class Todos extends Feature.Service<Todos>()("Todos", {
 *   props: Schema.Struct({ filter: Schema.Literals(["all", "open"]) })
 * }) {}
 *
 * const FakeTodos = Component.define({
 *   name: "FakeTodos",
 *   props: Todos.props,
 *   model: Schema.Struct({}),
 *   message: Schema.Never
 * }).make({
 *   init: () => ({}),
 *   update: ($) => $.model,
 *   view: (h) => h.el("p", "no todos")
 * })
 *
 * const TodosFake = Todos.toLayer(FakeTodos)
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const Service: <Self>() => <
  const Name extends string,
  Props extends Schema.Codec<any, any>,
  Events extends Schema.Codec<any, any> = Schema.Never
>(
  name: Name,
  schemas: {
    readonly props: Props
    readonly events?: Events | undefined
  }
) =>
  & Context.ServiceClass<
    Self,
    `feature/${Name}`,
    Implementation<Props["Type"], Events["Type"]>
  >
  & Service<Self, Props["Type"], Events["Type"]>
  & {
    readonly props: Props
    readonly events: Events
  } = () =>
  (
    name: string,
    schemas: {
      readonly props: Schema.Codec<any, any>
      readonly events?: Schema.Codec<any, any> | undefined
    }
  ): any => {
    const Base = Context.Service<any, Implementation<any, any>>()(
      `feature/${name}`
    )
    class FeatureService extends Base {
      static readonly [TypeId] = { name }
      static readonly props = schemas.props
      static readonly events = schemas.events ?? Schema.Never
      static render(
        this: unknown,
        _h: unknown,
        options: child.Options
      ): View.Child<any, any> {
        // `this` is the subclass the user declared, unless the method was detached.
        return child.make(
          isService(this) ? this : (FeatureService as any),
          options
        )
      }
      static toLayer<R>(
        component: Component.Mountable<any, any, R>
      ): Layer.Layer<any, never, R> {
        return Layer.effect(
          Base,
          Effect.map(Effect.context<R>(), (context) => ({
            component: component as Component.Mountable<any, any>,
            // The implementation's requirements are closed with the build site's
            // Context. The Layer's own Scope isn't part of that contract: the
            // runtime gives every instance its own.
            context: Context.omit(Scope.Scope)(context) as Context.Context<
              never
            >
          }))
        )
      }
    }
    return FeatureService
  }
