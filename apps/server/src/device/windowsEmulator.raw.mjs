import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
const spawn = NodeChildProcess.default.spawn;
NodeChildProcess.default.spawn = function (command, ...args) {
  if (typeof command === "string" && NodePath.basename(command).toLowerCase() === "emulator.exe") {
    const index = Array.isArray(args[0]) ? 1 : 0;
    args[index] = { ...args[index], detached: false, windowsHide: true };
  }
  return Reflect.apply(spawn, this, [command, ...args]);
};
NodeModule.syncBuiltinESMExports();
