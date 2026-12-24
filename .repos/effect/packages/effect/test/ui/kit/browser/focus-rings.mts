import type { Page } from "playwright"

export type FocusRing = readonly [name: string, visible: boolean]

/**
 * Records focus changes during `steps` as element names and `:focus-visible` states.
 * Names use popup text for menu and listbox descendants, or `#id` elsewhere.
 */
export const focusRings = async (
  page: Page,
  path: string,
  steps: ReadonlyArray<() => Promise<unknown>>
): Promise<Array<FocusRing>> => {
  // Start fresh so earlier pointer focus cannot mask Chromium's unwanted rings.
  await page.goto(path)
  await page.evaluate(() => {
    const rings: Array<FocusRing> = []
    ;(globalThis as unknown as { rings: Array<FocusRing> }).rings = rings
    addEventListener("focusin", (event) => {
      const target = event.composedPath()[0] as Element
      rings.push([
        target.closest("[role=menu],[role=listbox]")
          ? target.textContent ?? ""
          : "#" + target.id,
        target.matches(":focus-visible")
      ])
    }, true)
  })
  for (const step of steps) {
    await step()
    await page.waitForTimeout(100)
  }
  return page.evaluate(() => (globalThis as unknown as { rings: Array<FocusRing> }).rings)
}

export const ringed = (
  rings: ReadonlyArray<FocusRing>,
  ring: boolean
): Array<string> => rings.filter(([, visible]) => visible === ring).map(([name]) => name)
