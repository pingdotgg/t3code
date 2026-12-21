import { run } from "./run.mts"

const scene = (page) =>
  page.evaluate(() => {
    const root = document.getElementById("root")
    const live = root.shadowRoot?.firstElementChild ?? root
    const copy = live.nextElementSibling?.shadowRoot
      ? live.nextElementSibling
      : null
    const describe = (root) =>
      root === null ? null : {
        count: root.querySelector("main > button").textContent,
        dialog: (({ open, matches }) => ({
          open,
          modal: matches.call(root.querySelector("dialog"), ":modal"),
          popover: matches.call(root.querySelector("dialog"), ":popover-open")
        }))(root.querySelector("dialog")),
        menu: root.querySelector("[popover]:not(dialog)").matches(
          ":popover-open"
        )
      }
    const frame = document.querySelector("iframe[data-effect-ui-devtools]")
    const panel = frame.getBoundingClientRect()
    const dialog = (copy ?? live).querySelector("dialog")
      .getBoundingClientRect()
    const x = Math.max(panel.left, dialog.left) + 4
    const y = Math.max(panel.top, dialog.top) + 4
    const hit = document.elementFromPoint(x, y)
    const cursor = (element) => {
      const box = element.getBoundingClientRect()
      const at = [box.x + box.width / 2, box.y + box.height / 2]
      let hit = document.elementFromPoint(...at)
      if (hit === copy) hit = copy.shadowRoot.elementFromPoint(...at)
      return (hit === frame
        ? "frame"
        : hit === copy
        ? "copy"
        : hit.popover
        ? "cover"
        : hit.localName) + " " + getComputedStyle(hit).cursor
    }
    const shown = copy ?? live
    return {
      cursors: [
        cursor(shown.querySelector("main > button")),
        cursor(shown.querySelector("dialog")),
        cursor(shown.querySelector("[popover]:not(dialog)")),
        cursor(frame)
      ],
      styles: [
        document.documentElement.getAttribute("style"),
        document.body.getAttribute("style"),
        live.style.cursor
      ],
      panelOnTop: x > Math.min(panel.right, dialog.right) ||
        y > Math.min(panel.bottom, dialog.bottom) ||
        hit === frame,
      frameInTopLayer: frame.matches(":popover-open"),
      liveShown: getComputedStyle(live).display !== "none",
      live: describe(live),
      copy: describe(copy),
      inert: document.querySelectorAll("[inert]").length +
        (copy?.shadowRoot.querySelectorAll("[inert]").length ?? 0),
      blocked: document.querySelector(":modal") !== null
    }
  })

// Frame resizing and top-layer updates can lag behind the DOM. Keep the last scene for failure output.
const settle = async (page, ok) => {
  const until = Date.now() + 2_000
  let now = await scene(page)
  while (!ok(now) && Date.now() < until) {
    await page.waitForTimeout(20)
    now = await scene(page)
  }
  return now
}

const visit = async (page, url) => {
  await page.goto(url)
  await page.waitForSelector("body[data-ready]", { state: "attached" })

  await page.getByRole("button", { name: "Count 0" }).click()
  await page.getByRole("button", { name: "Open menu" }).click()
  await page.getByRole("button", { name: "Open dialog" }).click()
  await page.getByRole("dialog", { name: "Settings" }).waitFor()
  await page.getByRole("button", { name: "Close dialog" }).click()
  await page.getByRole("button", { name: "Count 1" }).click()
  await page.getByRole("button", { name: "Count 2" }).waitFor()

  const frame = page.frameLocator("iframe[data-effect-ui-devtools]")
  await frame.getByRole("button", { name: "Open the Effect UI inspector" })
    .click()
  await frame.getByRole("dialog", { name: "Effect UI inspector" }).waitFor()
  await frame.locator(".row-button", { hasText: "ClickedCount" }).last().click()
  return frame
}

const dialogUnderPanel = (scene) => scene.copy?.dialog.popover === true && scene.panelOnTop

const pause = async (page, frame) => {
  await frame.getByRole("button", { name: "Time travel", exact: true }).click({
    timeout: 5_000
  })
  await frame.getByRole("button", { name: "Resume the live page" }).waitFor()
  await frame.locator(".row-button", { hasText: "ClickedOpenDialog" }).first()
    .click()
  return settle(page, dialogUnderPanel)
}

await run("pause", async ({ browser, expect, failures, url }) => {
  const open = async (path) => {
    const page = await browser.newPage({
      viewport: { width: 1200, height: 800 }
    })
    page.on("pageerror", (error) => failures.push("page error " + String(error)))
    return [page, await visit(page, url + path)]
  }
  const [page, frame] = await open("pause.html")
  const travel = frame.getByRole("button", { name: "Time travel", exact: true })
  const tooltip = await travel.getAttribute("title")
  expect(
    tooltip === "Open the time travel slider at this entry",
    "the Time travel toggle has its tooltip",
    tooltip
  )
  const before = await scene(page)
  const paused = await pause(page, frame)
  expect(
    !paused.liveShown && paused.copy?.count === "Count 1",
    "the copy shows the entry while live is hidden",
    paused
  )
  expect(
    paused.copy?.dialog.popover === true && !paused.copy.dialog.modal,
    "the copy's modal dialog shows as a manual popover, not as a modal",
    paused.copy
  )
  expect(paused.copy?.menu === true, "the copy's popover shows", paused.copy)
  expect(
    !paused.blocked && paused.inert === 1,
    "nothing is a modal and only the copy's content is inert",
    paused
  )
  expect(
    paused.frameInTopLayer && paused.panelOnTop,
    "the panel stays above the copy's dialog",
    paused
  )

  await frame.getByRole("button", { name: "Close the inspector" }).click()
  await frame.getByRole("button", { name: "Open the Effect UI inspector" })
    .waitFor()
  const blocked = (scene) =>
    JSON.stringify(scene.cursors.slice(0, 3)) ===
      JSON.stringify([
        "copy not-allowed",
        "cover not-allowed",
        "cover not-allowed"
      ]) &&
    scene.cursors[3].startsWith("frame ")
  const collapsed = await settle(page, blocked)
  expect(
    blocked(collapsed),
    "with the panel closed, the copy, its dialog and its menu show not-allowed and the launcher keeps its cursors",
    collapsed
  )
  const badge = await frame.locator(".launch .paused-label").textContent()
  expect(
    /^Paused at #\d+$/.test(badge ?? ""),
    "the closed launcher shows Paused",
    badge
  )
  expect(
    (await scene(page)).copy !== null,
    "closing the panel keeps the page paused",
    null
  )

  await frame.locator(".launch").getByRole("button", {
    name: "Resume the live page"
  }).click({ timeout: 5_000 })
  const cleared = await frame.locator(".launch .paused").waitFor({
    state: "detached",
    timeout: 2_000
  }).then(() => true, () => false)
  expect(cleared, "Resume clears the launcher's badge", null)
  const unstyled = (scene) =>
    JSON.stringify(scene.styles) === JSON.stringify(before.styles) &&
    scene.cursors[0] === "button default"
  const restored = (scene) =>
    scene.copy === null && scene.inert === 0 && scene.liveShown
  const resumed = await settle(
    page,
    (scene) => unstyled(scene) && restored(scene)
  )
  expect(
    unstyled(resumed),
    "Resume leaves no cursor style behind",
    { resumed, before: before.styles }
  )
  expect(restored(resumed), "Resume restores the live root", resumed)

  await page.getByRole("button", { name: "Count 2" }).click({ timeout: 5_000 })
  await page.getByRole("button", { name: "Count 3" }).waitFor({
    timeout: 5_000
  })
  await page.getByRole("button", { name: "Open menu" }).click({
    timeout: 5_000
  })
  await page.getByRole("button", { name: "Open dialog" }).click({
    timeout: 5_000
  })
  await page.getByRole("dialog", { name: "Settings" }).waitFor({
    timeout: 5_000
  })
  const live = await scene(page)
  expect(
    live.live.dialog.modal === true,
    "the live dialog opens as a modal again",
    live
  )

  const [shadow, shadowFrame] = await open("pause.html?shadow")
  const inShadow = await pause(shadow, shadowFrame)
  expect(
    dialogUnderPanel(inShadow),
    "the panel stays above the copy's dialog when the app is in a shadow root",
    inShadow
  )
})
