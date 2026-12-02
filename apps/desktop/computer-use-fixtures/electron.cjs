const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");

app.setPath("userData", join(app.getPath("temp"), `y3-cua-electron-fixture-${process.pid}`));
app.whenReady().then(() => {
  app.setAccessibilitySupportEnabled(true);
  const window = new BrowserWindow({ width: 420, height: 320, title: "Y3 Electron fixture" });
  return window.loadFile(join(__dirname, "fixture.html"));
});
app.on("window-all-closed", () => app.quit());
