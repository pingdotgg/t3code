// Connects an account's own Boat and GitHub to the gateway, once. The values are never printed and never in a command line.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { gateway } from "./gateway.mjs";

const say = (name, result) =>
  console.log(name, result.error ? `NOT CONNECTED: ${result.error}` : "connected");
say(
  "boat",
  await gateway("account", { boat: fs.readFileSync(process.env.BOAT_KEY_FILE, "utf8").trim() }),
);
say(
  "github",
  await gateway("account", {
    github: execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim(),
  }),
);
