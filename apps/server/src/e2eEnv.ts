// @ts-nocheck -- throwaway: settings of this run
import * as FS from "node:fs"; for (const l of FS.readFileSync(new URL("./e2eOnly.txt", import.meta.url), "utf8").trim().split(/\s+/)) { const [k, v] = l.split("="); if (v) process.env[k] = v; }
