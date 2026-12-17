// Installed dependencies contain junctions. Remove only this install, leaving the sibling profile.
const fs = require("node:fs");
const path = require("node:path");

const app = path.join(process.cwd(), "app");
if (
  fs.lstatSync(app).isSymbolicLink() ||
  fs.realpathSync(app).toLowerCase() !== app.toLowerCase() ||
  fs.readFileSync(path.join(app, ".tinfinity-installed"), "utf8") !== "T-Infinity"
) {
  throw new Error("Refusing to remove an unknown installation");
}
fs.rmSync(app, { recursive: true, maxRetries: 3 });
