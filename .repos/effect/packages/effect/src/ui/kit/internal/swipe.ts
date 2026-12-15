// Swipe pieces shared by Drawer, Toast and Swipe.
import * as Schema from "../../../Schema.ts"
import { followPointer, onPath } from "./dom.ts"

export const SwipeDirection = Schema.Literals(["up", "down", "left", "right"])

export type SwipeDirection = typeof SwipeDirection.Type

// A release this fast, in px/ms, after this many px dismisses.
export const fastSwipeVelocity = 0.5
export const minSwipeThreshold = 10
// The px a pointer moves before a swipe picks its axis.
export const axisLockSlop = 6
// The shortest duration, in ms, a drag's average speed divides by.
export const minVelocityDuration = 50
const minSampleDuration = 4
const maxSampleAge = 80
const minSampleDistance = 1

export const ignoreAttribute = "data-swipe-ignore"

// What a swipe can't start from.
export const noSwipe = "[" + ignoreAttribute +
  "],button,a,input,select,textarea,label,[role=button],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option]"

export const isHorizontal = (direction: SwipeDirection): boolean => direction === "left" || direction === "right"

export const displacement = (
  direction: SwipeDirection,
  x: number,
  y: number
): number =>
  direction === "up"
    ? -y
    : direction === "down"
    ? y
    : direction === "left"
    ? -x
    : x

// Movement in a direction that isn't allowed resists.
export const damp = (delta: number, allowed: boolean): number =>
  allowed ? delta : Math.sign(delta) * Math.abs(delta) ** 0.5

export const freeze = (element: HTMLElement): () => void => {
  const { transition } = element.style
  element.style.transition = "none"
  return () => {
    element.style.transition = transition
  }
}

export interface Point {
  readonly x: number
  readonly y: number
}

interface Sample extends Point {
  readonly time: number
}

// Some Android devices send a stationary move just before the release, so a
// sample that didn't move doesn't replace the last one that did.
export interface Velocity {
  sample: Sample | null
  stationary: boolean
  x: number
  y: number
}

export const velocity = (): Velocity => ({
  sample: null,
  stationary: false,
  x: 0,
  y: 0
})

export const record = (state: Velocity, offset: Point, time: number): void => {
  if (!Number.isFinite(time) || time <= 0) return
  const last = state.sample
  if (last !== null && time > last.time) {
    const stationary = Math.abs(offset.x - last.x) < minSampleDistance &&
      Math.abs(offset.y - last.y) < minSampleDistance
    const skip = stationary && !state.stationary
    state.stationary = stationary
    if (skip) return
    const duration = Math.max(time - last.time, minSampleDuration)
    state.x = (offset.x - last.x) / duration
    state.y = (offset.y - last.y) / duration
  }
  state.sample = { x: offset.x, y: offset.y, time }
}

export const releaseVelocity = (
  state: Velocity,
  offset: Point,
  time: number
): Point => {
  const last = state.sample
  if (last === null || !Number.isFinite(time) || time < last.time) {
    return { x: state.x, y: state.y }
  }
  const age = time - last.time
  if (age > maxSampleAge) return { x: 0, y: 0 }
  const duration = Math.max(age, minSampleDuration)
  const dx = offset.x - last.x
  const dy = offset.y - last.y
  return {
    x: Math.abs(dx) >= minSampleDistance ? dx / duration : state.x,
    y: Math.abs(dy) >= minSampleDistance ? dy / duration : state.y
  }
}

// The `touch-action` that leaves the browser the pan along the axis no
// direction uses. None with no directions.
export const touchActionOf = (
  directions: ReadonlyArray<SwipeDirection>
): "none" | "pan-x" | "pan-y" | undefined => {
  const horizontal = directions.some(isHorizontal)
  const vertical = !directions.every(isHorizontal)
  return horizontal
    ? (vertical ? "none" : "pan-y")
    : vertical
    ? "pan-x"
    : undefined
}

export type SwipeReport = (
  event:
    | { readonly _tag: "StartedSwipe" }
    | {
      readonly _tag: "EndedSwipe"
      readonly dismissed: boolean
      readonly direction: SwipeDirection
    }
) => void

// Tracks swipes until the returned cleanup runs. Dismissal leaves movement
// and data-swipe-direction on the node so an exit can continue from release.
export const swipe = (
  node: HTMLElement,
  directions: ReadonlyArray<SwipeDirection>,
  movementX: string,
  movementY: string,
  report: SwipeReport,
  distance = 40,
  fast = fastSwipeVelocity
): () => void => {
  if (directions.length === 0) return () => {}
  let stop: (() => void) | undefined
  const onPointerDown = (down: PointerEvent) => {
    if (
      stop !== undefined || down.button !== 0 ||
      onPath(down, node, noSwipe)
    ) return
    const samples = velocity()
    record(samples, { x: 0, y: 0 }, down.timeStamp)
    let horizontal: boolean | undefined
    let point = { x: 0, y: 0 }
    let along = 0
    let thaw: (() => void) | undefined
    const directionOf = (delta: number): SwipeDirection =>
      horizontal
        ? (delta < 0 ? "left" : "right")
        : (delta < 0 ? "up" : "down")
    const move = (moved: PointerEvent) => {
      point = {
        x: moved.clientX - down.clientX,
        y: moved.clientY - down.clientY
      }
      record(samples, point, moved.timeStamp)
      if (horizontal === undefined) {
        if (Math.max(Math.abs(point.x), Math.abs(point.y)) < axisLockSlop) {
          return
        }
        horizontal = Math.abs(point.x) >= Math.abs(point.y)
        if (!directions.some((d) => isHorizontal(d) === horizontal)) {
          return stop?.()
        }
        thaw = freeze(node)
        report({ _tag: "StartedSwipe" })
      }
      const delta = horizontal ? point.x : point.y
      along = damp(delta, directions.includes(directionOf(delta)))
      node.style.setProperty(horizontal ? movementX : movementY, along + "px")
    }
    const unfollow = followPointer(node, down.pointerId, move, (ended) => {
      if (thaw === undefined) return stop?.()
      // A move with no button down is a lift. Anything else cancels.
      const released = ended.type === "pointerup" ||
        ended.type === "pointermove"
      if (ended.type === "pointerup") move(ended as PointerEvent)
      stop?.()
      const direction = directionOf(along)
      const moved = Math.abs(along)
      const last = releaseVelocity(samples, point, ended.timeStamp)
      const dismissed = released && directions.includes(direction) &&
        (moved >= distance ||
          moved >= minSwipeThreshold &&
            displacement(direction, last.x, last.y) >= fast)
      if (dismissed) node.setAttribute("data-swipe-direction", direction)
      else node.style.removeProperty(horizontal ? movementX : movementY)
      report({ _tag: "EndedSwipe", dismissed, direction })
    })
    stop = () => {
      unfollow()
      thaw?.()
      thaw = stop = undefined
    }
  }
  node.addEventListener("pointerdown", onPointerDown)
  return () => {
    node.removeEventListener("pointerdown", onPointerDown)
    stop?.()
  }
}
