import type { MouseInputEvent, Point } from "electron";

type MouseInput = Pick<MouseInputEvent, "type" | "globalX" | "globalY">;

const distance = (cursor: Point, { globalX = NaN, globalY = NaN }: MouseInput) =>
  Math.hypot(cursor.x - globalX, cursor.y - globalY);

/**
 * In fullscreen on a display above the main one, macOS follows a press near the window's top edge
 * with one move far away that never happened. The returned check is true for that move: the first
 * after a press, while the real cursor is still nearer the press than the place it reports.
 */
export function makeStrayMacMouseMoveCheck(cursorPosition: () => Point) {
  let press: MouseInput | null = null;
  return (input: MouseInput): boolean => {
    if (input.type === "mouseDown") press = input;
    else if (input.type === "mouseUp") press = null;
    if (press === null || input.type !== "mouseMove") return false;
    const down = press;
    press = null;
    const cursor = cursorPosition();
    return distance(cursor, down) < distance(cursor, input);
  };
}
