import * as NodeURL from "node:url";

const topic = "demo.ping";

export function activate(ctx) {
  const received = [];
  const unsubscribe = ctx.bus.subscribe(topic, (message) => {
    received.push(message);
  });
  ctx.bus.subscribe(topic, ({ payload }) => {
    if (payload === "throw") throw new Error("Synchronous fixture handler failure");
    if (payload === "reject") return Promise.reject(new Error("Async fixture handler failure"));
  });

  const route = (name, handler) => {
    ctx.registerHttpRoute(`/${name}`, async (request) =>
      Response.json(await handler(await request.json())),
    );
  };
  route("received", () => received);
  route("unsubscribe", () => {
    unsubscribe();
    unsubscribe();
    return true;
  });
  route("read", (page) => ctx.bus.read(topic, page ?? undefined));
  route("publish", ({ payload, dedupeKey }) => ctx.bus.publish(topic, payload, { dedupeKey }));
  route("import", () =>
    ctx.bots.importTemplate(NodeURL.fileURLToPath(new URL("./template/", import.meta.url))),
  );
  route("create", (input) => ctx.bots.create(input));
  route("list", () => ctx.bots.list());
  route("conversation", (id) => ctx.bots.openConversation(id));
  route("enable", (id) => ctx.bots.setEnabled(id, true));
  route("run", ({ id, input }) => ctx.bots.runNow(id, input));
  route("get-run", (id) => ctx.bots.getRun(id));
}
