export function activate(ctx) {
  ctx.registerHttpRoute("/ping", () =>
    Response.json({
      ok: true,
      pluginId: ctx.pluginId,
      dataDir: ctx.dataDir,
      sqlitePath: ctx.sqlitePath,
    }),
  );
  ctx.onDispose(() => {});
}
