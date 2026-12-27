import { run } from "../../../../../ui/devtools/test/browser/run.mts"

await run("dialog", async ({ browser, expect, failures, url }) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  page.on("pageerror", (error) => failures.push("page error " + String(error)))

  // Wait for the dialog's initial focus so it cannot override the check's focus.
  const opened = async (query = "") => {
    await page.goto(url + "dialog.html" + query)
    return page.waitForFunction(() => {
      const root = shadow ?? document
      const input = root.querySelector("[data-dialog-portal] input")
      return input !== null && root.activeElement === input && input
    })
  }
  const reaches = (state, arg) =>
    page.waitForFunction(state, arg, { timeout: 2000 }).then(
      () => true,
      () => false
    )
  // If focus never returns, the typing assertions below report the failure.
  const refocuses = (element) =>
    reaches(
      (element) => element.getRootNode().activeElement === element,
      element
    )
  const closes = () =>
    reaches(() =>
      (shadow ?? document).querySelector("[data-dialog-portal]") === null
    )

  await page.goto(url + "dialog.html")
  const visible = await page.getByRole("dialog").waitFor({
    state: "visible",
    timeout: 2000
  }).then(() => true, (error) => String(error).split("\n")[0])
  expect(
    visible === true,
    "An open dialog's role element is visible",
    visible
  )

  for (const query of ["", "?shadow"]) {
    await opened(query)
    await page.evaluate(() => (document.getElementById("root").tabIndex = -1))
    await page.mouse.move(400, 300)
    await page.mouse.down()
    const held = await page.evaluate(() =>
      (shadow ?? document).activeElement?.localName ?? null
    )
    await page.mouse.up()
    const closed = await closes()
    expect(
      held === "input" && closed,
      "A press outside a modal dialog's popup leaves focus in it, then closes it" +
        query,
      { held, closed }
    )
  }

  // An exiting dialog is inert, so its portal leaves the page pressable.
  await opened("?holdExit")
  await page.keyboard.press("Escape")
  const hit = await reaches(() => {
    const input = document.querySelector("[data-dialog-portal] input")
    const { x, y } = input.getBoundingClientRect()
    return document.elementFromPoint(x + 1, y + 1).closest(
      "[data-dialog-portal]"
    )
      === null
  })
  expect(hit, "A press passes through an exiting dialog to the page", hit)

  // A modal takes focus back from its host, so this needs trap-focus.
  await opened("?shadow&trapFocus")
  const onHost = await page.evaluate(() => {
    const host = document.getElementById("root")
    host.tabIndex = 0
    host.focus()
    return host.shadowRoot.activeElement === null
  })
  await page.keyboard.press("Escape")
  const closedByEscape = await closes()
  expect(
    onHost && closedByEscape,
    "Escape closes a trap-focus dialog while its shadow host has focus",
    { onHost, closedByEscape }
  )

  // Keys typed after an iframe shown above the modal takes focus stay in the
  // dialog, as the iframe's own document sends the dialog no focus events.
  const focused = await opened()
  await page.evaluate(async () => {
    const frame = document.createElement("iframe")
    frame.popover = "manual"
    frame.srcdoc = "<input id=f>"
    const loaded = new Promise((resolve) => (frame.onload = resolve))
    document.body.append(frame)
    await loaded
    frame.showPopover()
    await new Promise((resolve) => setTimeout(resolve, 50))
    document.querySelector("[data-dialog-portal] input").focus()
    frame.contentDocument.getElementById("f").focus()
  })
  await refocuses(focused)
  await page.keyboard.type("test")
  const typed = await page.evaluate(() => ({
    frame: document.querySelector("iframe").contentDocument.getElementById("f")
      .value,
    dialog: document.querySelector("[data-dialog-portal] input").value
  }))
  expect(
    typed.frame === "" && typed.dialog === "test",
    "Keys typed after an iframe above a modal takes focus stay in the dialog",
    typed
  )

  // Type after moving focus from a popup iframe to a background iframe.
  const input = (name) => page.frame(name).locator("input")
  const focus = (name) => input(name).evaluate((input) => input.focus())
  for (
    const [what, query, source, move] of [
      [
        "the same origin, via a second popup iframe after enabling modal mode",
        "?trapFocus",
        { srcdoc: "<input>" },
        async (field) => {
          await field.evaluate((field) =>
            field.parentElement.querySelector("button").click()
          )
          await page.waitForFunction(() =>
            document.querySelector("body > iframe").inert
          )
          // Both moves before the dialog's next frame.
          await input("next").evaluate(async (input) => {
            input.focus()
            await Promise.resolve()
            parent.frames.above.document.querySelector("input").focus()
          })
        }
      ],
      [
        "another origin, with the dialog in a closed root",
        "?shadow=closed",
        { src: "data:text/html,<input>" },
        () => focus("above")
      ]
    ]
  ) {
    const field = await opened(query)
    await field.evaluate(async (field, source) => {
      const add = (parent, name) =>
        new Promise((resolve) => {
          const frame = Object.assign(document.createElement("iframe"), source)
          frame.name = name
          frame.onload = () => resolve(frame)
          parent.append(frame)
        })
      // Exercise focus lookup through a child component's open shadow root.
      const held = field.nextElementSibling.attachShadow({ mode: "open" })
      await add(held, "inside")
      await add(held, "next")
      const above = await add(document.body, "above")
      above.popover = "manual"
      above.showPopover()
    }, source)
    await focus("inside")
    await page.keyboard.type("in")
    await move(field)
    await refocuses(field)
    await page.keyboard.type("test")
    const moved = {
      inside: await input("inside").inputValue(),
      above: await input("above").inputValue(),
      dialog: await field.evaluate((field) => field.value)
    }
    expect(
      moved.inside === "in" && moved.above === "" && moved.dialog === "test",
      "Keys typed after focus moves from an iframe in the popup to an " +
        "iframe above a modal, of " + what + ", stay in the dialog",
      moved
    )
  }

  // A closed root hides where an event came from, so these need its own tree.
  // A modal's page is inert, so the layer above can only take focus with
  // trap-focus.
  const aboveInClosedRoot = async () => {
    await opened("?shadow=closed&trapFocus")
    await page.evaluate(() => {
      const above = shadow.appendChild(document.createElement("button"))
      above.popover = "manual"
      above.showPopover()
      above.focus()
    })
  }
  // A keydown sent while Escape bubbles leaves Escape handled once.
  await aboveInClosedRoot()
  await page.evaluate(() => {
    const above = shadow.querySelector("button[popover]")
    document.getElementById("root").addEventListener("keydown", () => {
      above.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "x",
          bubbles: true,
          composed: true
        })
      )
    }, { once: true })
    // An unprevented Escape at the window confirms the dialog left it to the layer above.
    addEventListener("keydown", (event) => {
      if (event.key === "Escape") globalThis.escaped = event.defaultPrevented
    })
  })
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => "escaped" in globalThis)
  const kept = await page.evaluate(() => ({
    prevented: escaped,
    open: shadow.querySelector("[data-dialog-portal]") !== null
  }))
  expect(
    !kept.prevented && kept.open,
    "Escape on a layer above a dialog in a closed root keeps it open",
    kept
  )

  // An Escape stopped at the host, then sent again from the host itself.
  await aboveInClosedRoot()
  await page.evaluate(() => {
    const host = document.getElementById("root")
    host.addEventListener("keydown", (event) => event.stopPropagation(), {
      once: true
    })
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      composed: true,
      cancelable: true
    })
    shadow.querySelector("button[popover]").dispatchEvent(escape)
    host.dispatchEvent(escape)
  })
  expect(
    await closes(),
    "Escape sent again from a closed root's host closes the dialog",
    false
  )

  await opened("?shadow=closed&trapFocus")
  const onHostBox = await page.evaluate(() => {
    const host = document.getElementById("root")
    host.style.cssText = "display:block;padding-top:300px;min-height:500px"
    return shadow.elementFromPoint(400, 400) === host
  })
  await page.mouse.click(400, 400)
  const pressClosed = await closes()
  expect(
    onHostBox && pressClosed,
    "A press on a closed root's host closes a trap-focus dialog",
    { onHostBox, pressClosed }
  )
}, { root: import.meta.dirname })
