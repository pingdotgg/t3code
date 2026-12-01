// Writes conn-panel.json from src/panel.ts. `--check` fails instead when the file is stale.
import { panel } from "../src/panel";
import { validateManifest } from "../src/sdk/panel";

const path = new URL("../conn-panel.json", import.meta.url);
const problems = validateManifest(panel.manifest);
if (problems.length > 0) {
  console.error(`conn-panel.json would be invalid:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}

const file = Bun.file(path);
if (process.argv.includes("--check")) {
  const current = await file.json().catch(() => null);
  if (!Bun.deepEquals(current, JSON.parse(JSON.stringify(panel.manifest)), true)) {
    console.error("conn-panel.json is out of date with src/panel.ts. Run `bun run manifest`.");
    process.exit(1);
  }
} else {
  const { format } = await import("oxfmt");
  const { code, errors } = await format("conn-panel.json", JSON.stringify(panel.manifest, null, 2));
  if (errors.length > 0) throw new Error(errors.map((error) => error.message).join("\n"));
  if (!(await file.exists()) || (await file.text()) !== code) {
    await Bun.write(path, code);
    console.log("Wrote conn-panel.json");
  }
}
