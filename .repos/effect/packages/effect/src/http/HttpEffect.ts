/**
 * Runs Effect HTTP server handlers at platform boundaries.
 *
 * This module turns effects that produce `HttpServerResponse` values into Web
 * `Request` handlers and other server adapters. It also applies middleware,
 * converts failures into responses, runs hooks before a response is sent, and
 * manages request scopes for streamed responses.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Cause from "../Cause.ts"
import * as Context from "../Context.ts"
import * as Effect from "../Effect.ts"
import * as Exit from "../Exit.ts"
import * as Fiber from "../Fiber.ts"
import { constVoid, dual } from "../Function.ts"
import { contA, contE } from "../internal/core.ts"
import { effectIsExit, fiberEnterUninterruptibleUnsafe, reportCauseUnsafe } from "../internal/effect.ts"
import { isSchemaError } from "../internal/schemaError.ts"
import * as Layer from "../Layer.ts"
import * as Scope from "../Scope.ts"
import * as Stream from "../Stream.ts"
import { nativeTracer } from "../Tracer.ts"
import * as HttpBody from "./HttpBody.ts"
import { type HttpMiddleware, isTracerDisabledUnsafe, tracer } from "./HttpMiddleware.ts"
import { causeResponse, ClientAbort, HttpServerError, InternalError } from "./HttpServerError.ts"
import { HttpServerRequest } from "./HttpServerRequest.ts"
import * as Request from "./HttpServerRequest.ts"
import { isRespondable } from "./HttpServerRespondable.ts"
import type { HttpServerResponse } from "./HttpServerResponse.ts"
import * as Response from "./HttpServerResponse.ts"
import * as requestState from "./internal/requestState.ts"

/**
 * Runs an HTTP server effect, sends the produced response with the supplied handler, and converts failures into HTTP responses.
 * On handler failure, the request scope closes with the original cause. If the
 * response body was transferred with `scopeTransferToStream`, the scope closes
 * with the body's exit once both the request and the body have finished.
 * If the send handler returns an `HttpServerResponse`, such as the `101`
 * response of an upgraded request, middleware observes it in place of the
 * handler's response. Pre-response handlers also run on a response that
 * middleware returns without running `self`.
 *
 * **Gotchas**
 *
 * `self`, the middleware and `handleResponse` run uninterruptibly, so an
 * interrupt, which server adapters send on client disconnect and shutdown,
 * takes effect once the response is handled. Wrap `self` in
 * `Effect.interruptible` to let it be interrupted while producing the response.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const toHandled = <E, R, EH, RH>(
  self: Effect.Effect<HttpServerResponse, E, R>,
  handleResponse: (
    request: HttpServerRequest,
    response: HttpServerResponse
  ) => Effect.Effect<unknown, EH, RH>,
  middleware?: HttpMiddleware | undefined
): Effect.Effect<void, never, Exclude<R | RH | HttpServerRequest, Scope.Scope>> => {
  const handleCause = (frame: RequestFrame, cause: Cause.Cause<E | EH | HttpServerError>) => {
    frame.cause = cause
    const request = frame.request
    return Effect.flatMapEager(causeResponse(cause), ([response, cause]) => {
      const fiber = Fiber.getCurrent()!
      reportServerCauseUnsafe(fiber, cause)
      const handler = frame.preResponseHandler
      const cont = cause.reasons.length === 0 ? Effect.succeed(response) : Effect.failCause(cause)
      if (handler === undefined) {
        ;(request as any)[handledSymbol] = true
        return Effect.flatMapEager(
          handleResponse(request, response),
          () => cont
        )
      }
      frame.preResponseHandler = undefined

      return Effect.flatMapEager(
        Effect.flatMapEager(handler(request, response), (response) => {
          ;(request as any)[handledSymbol] = true
          return handleResponse(request, response)
        }),
        () => cont
      )
    })
  }

  const sendResponse = (
    frame: RequestFrame,
    response: HttpServerResponse
  ): Effect.Effect<HttpServerResponse, EH | HttpServerError, RH> => {
    const request = frame.request
    const handler = frame.preResponseHandler
    if (handler === undefined) {
      ;(request as any)[handledSymbol] = true
      return Effect.mapEager(
        handleResponse(request, response),
        (sent) => Response.isHttpServerResponse(sent) ? sent : response
      )
    }
    // Clear before calling the hook so recovery cannot run it again, even if it throws.
    frame.preResponseHandler = undefined
    return Effect.flatMapEager(handler(request, response), (sentResponse) => {
      ;(request as any)[handledSymbol] = true
      return Effect.mapEager(
        handleResponse(request, sentResponse),
        (sent) => Response.isHttpServerResponse(sent) ? sent : response
      )
    })
  }

  const withMiddleware = (frame: RequestFrame): Effect.Effect<
    unknown,
    E | EH | HttpServerError,
    HttpServerRequest | R | RH
  > => {
    const request = frame.request
    const responded = Effect.matchCauseEffect(self, {
      onSuccess: (response) => sendResponse(frame, response),
      onFailure: (cause) => handleCause(frame, cause)
    })
    return middleware === undefined ?
      responded :
      Effect.matchCauseEffect(tracer(middleware(responded)), {
        onFailure(cause) {
          reportServerCauseUnsafe(Fiber.getCurrent()!, cause)
          return handledSymbol in request ? Effect.void : sendCause(frame, cause)
        },
        onSuccess(response) {
          return handledSymbol in request ? Effect.void : sendUnhandled(frame, response)
        }
      })
  }

  // Recover hook failures with an error response, but never retry a response write.
  const sendUnhandled = (
    frame: RequestFrame,
    response: HttpServerResponse
  ): Effect.Effect<unknown, EH | HttpServerError, RH> =>
    Effect.catchCause(Effect.suspend(() => sendResponse(frame, response)), (cause) => {
      if (handledSymbol in frame.request) return Effect.failCause(cause)
      reportServerCauseUnsafe(Fiber.getCurrent()!, cause)
      return sendCause(frame, cause)
    })

  const sendCause = (
    frame: RequestFrame,
    cause: Cause.Cause<unknown>
  ): Effect.Effect<unknown, EH | HttpServerError, RH> =>
    Effect.matchCauseEffectEager(causeResponse(cause), {
      onFailure: () => handleResponse(frame.request, Response.empty({ status: 500 })),
      onSuccess: ([response]) => sendUnhandled(frame, response)
    })

  // Apply tracing lazily so disabled requests can use the single-frame path.
  const traced = (frame: RequestFrame) =>
    tracer(
      withMiddleware(frame) as Effect.Effect<
        HttpServerResponse,
        E | EH | HttpServerError,
        HttpServerRequest | R | RH
      >
    )

  // Handle untraced requests without middleware in one continuation frame.
  // Effectful writes use `finishAfter` to restore state and close the scope.
  const finishAfter = (
    frame: RequestFrame,
    fiber: Fiber.Fiber<unknown, unknown>,
    effect: Effect.Effect<unknown, unknown, unknown>
  ) =>
    Effect.onExitPrimitive(effect, (exit) => {
      fiber.setContext(frame.prev)
      return frame.finish(exit)
    }, true)

  class RequestFrame extends requestState.RequestState implements RequestScopeJoin {
    readonly scope: Scope.Closeable
    readonly prev: Context.Context<never>
    readonly request: HttpServerRequest
    cause: Cause.Cause<E | EH | HttpServerError> | undefined
    finished = false
    transferred = false
    bodyExit: Exit.Exit<unknown, unknown> | undefined = undefined
    constructor(scope: Scope.Closeable, prev: Context.Context<never>, request: HttpServerRequest) {
      super()
      this.scope = scope
      this.prev = prev
      this.request = request
      ;(scope as any)[requestScopeJoin] = this
    }
    // Marks the request as finished and closes its scope. A transferred body
    // owns the exit, so the scope closes with the body's exit once both have finished.
    finish(exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> | undefined {
      this.finished = true
      if (this.transferred) {
        return this.bodyExit === undefined ? undefined : Scope.closeUnsafe(this.scope, this.bodyExit)
      }
      if (scopeEjected in this.scope) return undefined
      return Scope.closeUnsafe(this.scope, this.cause === undefined ? exit : Exit.failCause(this.cause))
    }
    finishBody(exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> {
      // A body can be transferred more than once. The first exit wins, so a
      // later transfer cannot replace it before the request finishes.
      this.bodyExit ??= exit
      return this.finished ? Scope.close(this.scope, this.bodyExit) : Effect.void
    }
    [contA](response: HttpServerResponse, fiber: Fiber.Fiber<unknown, unknown>) {
      const sent = sendResponse(this, response)
      // Most response writes complete synchronously.
      if (effectIsExit(sent) && sent._tag === "Success") {
        fiber.setContext(this.prev)
        const closed = this.finish(sent)
        return closed === undefined ? sent : Effect.flatMap(closed, () => sent)
      }
      return finishAfter(this, fiber, sent)
    }
    [contE](cause: Cause.Cause<E | EH | HttpServerError>, fiber: Fiber.Fiber<unknown, unknown>) {
      return finishAfter(this, fiber, handleCause(this, cause))
    }
  }

  return Effect.withFiber((fiber) => {
    fiberEnterUninterruptibleUnsafe(fiber)
    const scope = Scope.makeUnsafe()
    const frame = new RequestFrame(scope, fiber.context, Context.getUnsafe(fiber.context, HttpServerRequest))
    fiber.setContext(Context.add(Context.add(frame.prev, Scope.Scope, scope), requestState.CurrentRequestState, frame))
    // The native tracer has no backend, so its spans are unobservable.
    const currentTracer = fiber.cache.tracer
    if (
      middleware === undefined &&
      (currentTracer === undefined || currentTracer === nativeTracer || isTracerDisabledUnsafe(fiber, frame.request))
    ) {
      ;(fiber as any)._stack.push(frame)
      return self
    }
    return finishAfter(frame, fiber, middleware === undefined ? traced(frame) : withMiddleware(frame))
  }) as any
}

const handledSymbol = Symbol.for("effect/http/HttpEffect/handled")

// Client errors that `HttpServerRespondable.toResponseOrElse` answers with 400
// or 404. They are not reported.
const isClientError = (u: unknown) => !isRespondable(u) && (isSchemaError(u) || Cause.isNoSuchElementError(u))

// Both reporting paths can see the same cause. Reusing its filtered cause lets
// reporters skip the second report.
const reportableCauses = new WeakMap<Cause.Cause<unknown>, Cause.Cause<unknown>>()

const reportServerCauseUnsafe = (fiber: Fiber.Fiber<unknown, unknown>, cause: Cause.Cause<unknown>) => {
  let reportable = reportableCauses.get(cause)
  if (reportable === undefined) {
    const reasons = cause.reasons.filter((reason) => reason._tag !== "Fail" || !isClientError(reason.error))
    reportable = reasons.length === cause.reasons.length ? cause : Cause.fromReasons(reasons)
    reportableCauses.set(cause, reportable)
  }
  reportCauseUnsafe(fiber, reportable)
}

/**
 * Disables automatic closing for an HTTP request scope.
 *
 * **When to use**
 *
 * Use when the host must keep the scope created by `toHandled` open past the
 * response and its body, for example while background work still uses request
 * resources.
 *
 * **Details**
 *
 * Only the close that runs when the request finishes is disabled. A body
 * transferred with `scopeTransferToStream` still closes the scope when it
 * exits. If the body is not transferred anywhere, whether in the handler,
 * middleware or `handleResponse`, the scope stays open until the host closes
 * it with `Scope.close` and its chosen exit.
 *
 * **Gotchas**
 *
 * Without `scopeTransferToStream`, finishing or aborting the body does not
 * release request resources. The host must close the scope on every path,
 * including failures and interruption, or those resources can leak.
 *
 * @stability unstable
 * @category resource management
 * @since 4.0.0
 */
export const scopeDisableClose = (scope: Scope.Scope): void => {
  ;(scope as any)[scopeEjected] = true
}

/**
 * Returns a streaming server response that closes the request scope with the body stream's exit.
 *
 * **Details**
 *
 * For a request scope created by `toHandled`, the scope closes once both the
 * body stream has exited and the request has finished, including middleware
 * and tracing. If the body exits first, for example because the request
 * signal was already aborted, the close waits for the request. Any other scope
 * closes as soon as the body stream exits.
 *
 * Responses without a stream body are returned unchanged and the request scope
 * keeps its usual close.
 *
 * @stability unstable
 * @category resource management
 * @since 4.0.0
 */
export const scopeTransferToStream = (
  response: HttpServerResponse
): HttpServerResponse => {
  if (response.body._tag !== "Stream") {
    return response
  }
  const fiber = Fiber.getCurrent()!
  const scope = Context.getUnsafe(fiber.context, Scope.Scope) as Scope.Closeable
  scopeDisableClose(scope)
  const join: RequestScopeJoin | undefined = (scope as any)[requestScopeJoin]
  if (join !== undefined) join.transferred = true
  return Response.setBodyKeepHeaders(
    response,
    HttpBody.stream(
      Stream.onExit(
        response.body.stream,
        join === undefined ? (exit) => Scope.close(scope, exit) : (exit) => join.finishBody(exit)
      ),
      response.body.contentType,
      response.body.contentLength
    )
  )
}

const scopeEjected = Symbol.for("effect/http/HttpEffect/scopeEjected")

// Close coordination for a request scope created by `toHandled`. A transferred
// body and the request frame both have to finish before the scope closes.
interface RequestScopeJoin {
  transferred: boolean
  finishBody(exit: Exit.Exit<unknown, unknown>): Effect.Effect<void>
}

const requestScopeJoin = Symbol.for("effect/http/HttpEffect/requestScopeJoin")

/**
 * Function run with the current request and response just before the response is sent, allowing the response to be replaced or failing with `HttpServerError`.
 *
 * @stability unstable
 * @category handlers
 * @since 4.0.0
 */
export type PreResponseHandler = (
  request: HttpServerRequest,
  response: HttpServerResponse
) => Effect.Effect<HttpServerResponse, HttpServerError>

/**
 * Registers an additional pre-response handler for the current HTTP server request.
 *
 * @stability unstable
 * @category handlers
 * @since 4.0.0
 */
export const appendPreResponseHandler = (handler: PreResponseHandler): Effect.Effect<void, never, HttpServerRequest> =>
  withPreResponseHandler(Effect.void, handler)

/**
 * Registers a pre-response handler for the HTTP server request that owns the
 * supplied fiber context. Does nothing outside a server request.
 *
 * @stability unstable
 * @category unsafe
 * @since 4.0.0
 */
export const appendPreResponseHandlerUnsafe: (
  context: Context.Context<never>,
  handler: PreResponseHandler
) => void = requestState.appendPreResponseHandlerUnsafe

/**
 * Runs an effect after registering a pre-response handler for the current HTTP server request.
 *
 * @stability unstable
 * @category handlers
 * @since 4.0.0
 */
export const withPreResponseHandler: {
  (handler: PreResponseHandler): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R | HttpServerRequest>
  <A, E, R>(self: Effect.Effect<A, E, R>, handler: PreResponseHandler): Effect.Effect<A, E, R | HttpServerRequest>
} = dual<
  (
    handler: PreResponseHandler
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R | HttpServerRequest>,
  <A, E, R>(self: Effect.Effect<A, E, R>, handler: PreResponseHandler) => Effect.Effect<A, E, R | HttpServerRequest>
>(2, (self, handler) =>
  Effect.withFiber((fiber) => {
    appendPreResponseHandlerUnsafe(fiber.context, handler)
    return self
  }))

/**
 * Converts an HTTP server effect into a Web `Request` handler using the supplied base context and optional middleware.
 *
 * **Gotchas**
 *
 * The effect runs uninterruptibly by default, so aborting the request's
 * `signal` does not stop it before it produces a response. Wrap the effect in
 * `Effect.interruptible` to let an abort interrupt it.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const toWebHandlerWith = <Provided, R = never, ReqR = Exclude<R, Provided | Scope.Scope | HttpServerRequest>>(
  context: Context.Context<Provided>
) =>
<E>(
  self: Effect.Effect<HttpServerResponse, E, R>,
  middleware?: HttpMiddleware | undefined
): [ReqR] extends [never] ?
  (request: Request, context?: Context.Context<never> | undefined) => Promise<globalThis.Response>
  : (request: Request, context: Context.Context<ReqR>) => Promise<globalThis.Response> =>
{
  const resolveSymbol = Symbol.for("@effect/platform/HttpApp/resolve")
  const httpApp = toHandled(self, (request, response) => {
    const withoutBody = request.method === "HEAD"
    if (!Response.omitsBody(response, withoutBody)) {
      // The transferred request scope closes when an abort interrupts the body, even if it is no longer read.
      response = scopeTransferToStream(response)
    }
    ;(request as any)[resolveSymbol](
      Response.toWeb(response, { withoutBody, context, signal: (request.source as globalThis.Request).signal })
    )
    return Effect.void
  }, middleware)
  return (request: Request, _context?: Context.Context<never> | undefined): Promise<globalThis.Response> =>
    new Promise((resolve) => {
      let reqContext = context
      if (Context.isContext(_context)) {
        for (const [key, value] of _context.mapUnsafe) {
          reqContext = Context.addUnsafe(reqContext, key, value)
        }
      }
      const httpServerRequest = Request.fromWeb(request)
      reqContext = Context.add(reqContext, HttpServerRequest, httpServerRequest)
      ;(httpServerRequest as any)[resolveSymbol] = resolve
      const fiber = Effect.runForkWith(reqContext)(httpApp as any)
      const signal = request.signal
      if (fiber.pollUnsafe() === undefined && signal) {
        const onAbort = () => fiber.interruptUnsafe(undefined, ClientAbort.annotation)
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener("abort", onAbort, { once: true })
          fiber.addObserver(() => signal.removeEventListener("abort", onAbort))
        }
      }
    })
}

/**
 * Converts an HTTP server effect into a Web `Request` handler using an empty base context.
 *
 * **Gotchas**
 *
 * The effect runs uninterruptibly by default, so aborting the request's
 * `signal` does not stop it before it produces a response. Wrap the effect in
 * `Effect.interruptible` to let an abort interrupt it.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const toWebHandler: <E>(
  self: Effect.Effect<HttpServerResponse, E, HttpServerRequest | Scope.Scope>,
  middleware?: HttpMiddleware | undefined
) => (request: Request, context?: Context.Context<never> | undefined) => Promise<globalThis.Response> =
  toWebHandlerWith(Context.empty())

/**
 * Builds a Web `Request` handler from a layer and handler factory, returning `handler`, `ready`, and `dispose` functions.
 *
 * **Details**
 *
 * Every call to `dispose` returns the same promise, which resolves once the
 * layer resources have been released.
 *
 * `ready()` returns a promise that resolves once the handler is installed or
 * rejects with the build error.
 *
 * Layer construction starts immediately. Requests wait for the build to finish
 * and reject with the build error if it fails.
 *
 * **Gotchas**
 *
 * The effect runs uninterruptibly by default, so aborting the request's
 * `signal` does not stop it before it produces a response. Wrap the effect in
 * `Effect.interruptible` to let an abort interrupt it.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const toWebHandlerLayerWith = <
  E,
  Provided,
  LE,
  R,
  ReqR = Exclude<R, Provided | Scope.Scope | HttpServerRequest>
>(
  layer: Layer.Layer<Provided, LE>,
  options: {
    readonly toHandler: (
      context: Context.Context<Provided>
    ) => Effect.Effect<Effect.Effect<HttpServerResponse, E, R>, LE>
    readonly middleware?: HttpMiddleware | undefined
    readonly memoMap?: Layer.MemoMap | undefined
  }
): {
  readonly dispose: () => Promise<void>
  readonly ready: () => Promise<void>
  readonly handler: [ReqR] extends [never] ? (
      request: Request,
      context?: Context.Context<never> | undefined
    ) => Promise<globalThis.Response>
    : (
      request: Request,
      context: Context.Context<ReqR>
    ) => Promise<globalThis.Response>
} => {
  const scope = Scope.makeUnsafe()
  let disposing: Promise<void> | undefined
  const dispose = () => disposing ??= Effect.runPromise(Scope.close(scope, Exit.void))

  let handlerCache:
    | ((request: Request, context?: Context.Context<ReqR> | undefined) => Promise<globalThis.Response>)
    | undefined
  const readyPromise = Effect.runPromise(Effect.gen(function*() {
    const context = yield* (options.memoMap
      ? Layer.buildWithMemoMap(layer, options.memoMap, scope)
      : Layer.buildWithScope(layer, scope))
    handlerCache = toWebHandlerWith<Provided, R>(context)(
      yield* options.toHandler(context),
      options.middleware
    ) as any
  }))
  // Prevent unhandled rejections at startup; ready() and requests still reject.
  readyPromise.catch(constVoid)
  const ready = () => readyPromise
  function handler(
    request: Request,
    context?: Context.Context<ReqR> | undefined
  ): Promise<globalThis.Response> {
    if (handlerCache) {
      return handlerCache(request, context)
    }
    return readyPromise.then(() => handlerCache!(request, context))
  }
  return { dispose, ready, handler: handler as any } as const
}

/**
 * Builds a Web `Request` handler for an HTTP server effect using a layer to provide its services, returning `handler`, `ready`, and `dispose` functions.
 *
 * **Details**
 *
 * Every call to `dispose` returns the same promise, which resolves once the
 * layer resources have been released.
 *
 * `ready()` returns a promise that resolves once the handler is installed or
 * rejects with the build error.
 *
 * Layer construction starts immediately. Requests wait for the build to finish
 * and reject with the build error if it fails.
 *
 * **Gotchas**
 *
 * The effect runs uninterruptibly by default, so aborting the request's
 * `signal` does not stop it before it produces a response. Wrap the effect in
 * `Effect.interruptible` to let an abort interrupt it.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const toWebHandlerLayer = <E, R, Provided, LE, ReqR = Exclude<R, Provided | Scope.Scope | HttpServerRequest>>(
  self: Effect.Effect<HttpServerResponse, E, R>,
  layer: Layer.Layer<Provided, LE>,
  options?: {
    readonly middleware?: HttpMiddleware | undefined
    readonly memoMap?: Layer.MemoMap | undefined
  } | undefined
): {
  readonly dispose: () => Promise<void>
  readonly ready: () => Promise<void>
  readonly handler: [ReqR] extends [never]
    ? (request: Request, context?: Context.Context<never> | undefined) => Promise<globalThis.Response>
    : (
      request: Request,
      context: Context.Context<ReqR>
    ) => Promise<globalThis.Response>
} =>
  toWebHandlerLayerWith(layer, {
    ...options,
    toHandler: () => Effect.succeed(self)
  })

/**
 * Adapts a Web `Request` handler into an HTTP server effect for the current `HttpServerRequest`.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const fromWebHandler = (
  handler: (request: Request) => Promise<Response>
): Effect.Effect<HttpServerResponse, HttpServerError, HttpServerRequest> =>
  Effect.callback((resume, signal) => {
    const fiber = Fiber.getCurrent()!
    const request = Context.getUnsafe(fiber.context, HttpServerRequest)
    const requestResult = Request.toWebResult(request, {
      signal,
      context: fiber.context
    })
    if (requestResult._tag === "Failure") {
      return resume(Effect.fail(new HttpServerError({ reason: requestResult.failure })))
    }
    handler(requestResult.success).then(
      (response) => resume(Effect.succeed(Response.fromWeb(response))),
      (cause) =>
        resume(Effect.fail(
          new HttpServerError({
            reason: new InternalError({
              cause,
              request,
              description: "HttpApp.fromWebHandler: Error in handler"
            })
          })
        ))
    )
  })
