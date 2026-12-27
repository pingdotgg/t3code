// Configure the inherited desktop shell before its early Electron setup reads any state.
const NodeOS = require("node:os");
const NodePath = require("node:path");
const NodeProcess = require("node:process");
NodeProcess.env.T3CODE_HOME = NodePath.join(NodeOS.homedir(), ".kepler", "desktop");
NodeProcess.env.T3CODE_DESKTOP_APP_USER_MODEL_ID = "com.kaventures.kepler";
NodeProcess.env.T3CODE_DISABLE_AUTO_UPDATE = "1";
NodeProcess.env.T3CODE_NO_TELEMETRY = "1";
delete NodeProcess.env.VITE_DEV_SERVER_URL;
require("./apps/desktop/dist-electron/boot.cjs");
