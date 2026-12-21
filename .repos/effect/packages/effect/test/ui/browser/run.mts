import { build } from "esbuild"
import { fileURLToPath } from "node:url"
import { chromium, type Page } from "playwright"

/**
 * The bundled test must set `data-ready` on the body before its assertions can run.
 */
export const run = async (
  name: string,
  markup: string,
  check: (
    page: Page,
    expect: (ok: unknown, what: string, detail: unknown) => void
  ) => Promise<void>,
  headers?: Record<string, string>
): Promise<void> => {
  const at = process.argv.indexOf("--executable")
  const executablePath = at >= 0 ? process.argv[at + 1] : process.env.CHROMIUM

  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(`./${name}.ts`, import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2023",
    logLevel: "silent"
  })
  const html = `<!doctype html>
<html>
  <body>
    ${markup}
    <script type="module">${
    bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")
  }</script>
  </body>
</html>`

  const browser = await chromium.launch({ executablePath })
  const failures: Array<string> = []
  const expect = (ok: unknown, what: string, detail: unknown) => {
    if (!ok) failures.push(what + " " + JSON.stringify(detail))
  }

  try {
    const page = await browser.newPage({
      viewport: { width: 800, height: 600 }
    })
    page.on(
      "pageerror",
      (error) => failures.push("page error " + String(error))
    )
    await page.route(
      "http://check.test/",
      (route) =>
        route.fulfill({ contentType: "text/html", body: html, headers })
    )
    await page.goto("http://check.test/")
    await page.waitForSelector("body[data-ready]", { state: "attached" })
    await check(page, expect)
  } catch (error) {
    failures.push(String(error).split("\n")[0])
  } finally {
    await browser.close()
  }

  if (failures.length > 0) {
    console.error(failures.join("\n"))
    process.exit(1)
  }
  console.log(`check-${name}: ok`)
}
