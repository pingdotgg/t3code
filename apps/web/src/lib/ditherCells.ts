/**
 * Shared 8x8 Bayer dithering matrix and cell alpha curve.
 * Adapted from Better T3 (MIT License, paolo-auletta/better-t3).
 */

/** The cell size every dithered surface shares, in CSS pixels. */
export const DITHER_CELL = 2;

/** An 8x8 Bayer matrix, so a long fade has 64 steps instead of visible bands. */
const BAYER = (() => {
  let matrix = [[0]];
  while (matrix.length < 8) {
    const size = matrix.length;
    matrix = Array.from({ length: size * 2 }, (_, y) =>
      Array.from({ length: size * 2 }, (_, x) => {
        const offset = y < size ? (x < size ? 0 : 2) : x < size ? 3 : 1;
        return 4 * matrix[y % size]![x % size]! + offset;
      }),
    );
  }
  return matrix.map((row) => row.map((value) => (value + 0.5) / 64));
})();

/**
 * One cell's opacity, `distance` cells in from the end of a fill that fades over `reach` cells:
 * solid at the end, sparser the further back it lies. Unlit cells brighten toward the end as well,
 * so the fill has no holes and closes without specks.
 */
export function cellAlpha(distance: number, reach: number, x: number, y: number) {
  const near = Math.max(0, 1 - distance / reach);
  const density = 0.04 + 1.12 * near ** 1.5;
  return density > BAYER[y & 7]![x & 7]! ? 0.42 + 0.58 * near ** 0.6 : 0.2 + 0.5 * near ** 1.6;
}
