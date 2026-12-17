import * as Equal from "effect/Equal";

/**
 * Structural equality for decoded wire data: plain objects and arrays compare by content, values
 * like `DateTime` by their own `Equal`, and a missing field equals an undefined one.
 *
 * `Schema.toEquivalence` re-validates every union member against both sides, so comparing a
 * thread's rows on each live update cost hundreds of ms on a mid-range Android phone.
 */
export function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      const leftItem = left[index];
      const rightItem = right[index];
      if (leftItem !== rightItem && !sameData(leftItem, rightItem)) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.prototype && prototype !== null) {
    return Equal.isEqual(left) && Equal.equals(left, right);
  }
  if (Object.getPrototypeOf(right) !== prototype) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key in leftRecord) {
    const leftValue = leftRecord[key];
    const rightValue = rightRecord[key];
    if (leftValue !== rightValue && !sameData(leftValue, rightValue)) return false;
  }
  for (const key in rightRecord) {
    if (rightRecord[key] !== undefined && !Object.hasOwn(leftRecord, key)) return false;
  }
  return true;
}

/** Structural equality for plain objects while ignoring a small set of top-level keys without cloning. */
export function sameDataIgnoring(
  left: object,
  right: object,
  ignoredKeys: ReadonlySet<string>,
): boolean {
  if (left === right) return true;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key in leftRecord) {
    if (ignoredKeys.has(key)) continue;
    const leftValue = leftRecord[key];
    const rightValue = rightRecord[key];
    if (leftValue !== rightValue && !sameData(leftValue, rightValue)) return false;
  }
  for (const key in rightRecord) {
    if (ignoredKeys.has(key)) continue;
    if (rightRecord[key] !== undefined && !Object.hasOwn(leftRecord, key)) return false;
  }
  return true;
}
