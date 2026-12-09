export function activate(ctx) {
  ctx.registerHttpRoute("/before-crash", () => Response.json({ ok: true }));
  throw new Error("Simulated plugin activation crash");
}
