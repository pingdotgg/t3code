export function activate(ctx) {
  ctx.registerHttpRoute("/ping", () =>
    Response.json({
      ok: true,
      version: "0.2.0",
      pluginId: ctx.pluginId,
    }),
  );
  ctx.onDispose(() => {});
}
