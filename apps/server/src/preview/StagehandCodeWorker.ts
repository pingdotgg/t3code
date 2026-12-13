export const browserQueries = [
  "locator",
  "frameLocator",
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByTestId",
  "getByAltText",
  "getByTitle",
];
export const browserLocatorTransforms = [
  ...browserQueries,
  "first",
  "last",
  "nth",
  "filter",
  "contentFrame",
];
const sharedOperations = [
  "click",
  "fill",
  "type",
  "press",
  "hover",
  "check",
  "uncheck",
  "selectOption",
  "inputValue",
  "textContent",
  "innerText",
  "getAttribute",
  "isVisible",
  "isEnabled",
  "isDisabled",
  "isChecked",
];
export const browserOperations = {
  page: [
    ...sharedOperations,
    "goto",
    "reload",
    "goBack",
    "goForward",
    "title",
    "content",
    "evaluate",
    "waitForLoadState",
    "waitForURL",
    "waitForTimeout",
    "viewportSize",
  ],
  locator: [
    ...sharedOperations,
    "pressSequentially",
    "setChecked",
    "allTextContents",
    "allInnerTexts",
    "evaluate",
    "evaluateAll",
    "count",
    "innerHTML",
    "waitFor",
    "scrollIntoViewIfNeeded",
    "boundingBox",
    "focus",
    "blur",
  ],
  keyboard: ["press", "type", "insertText"],
  mouse: ["click", "move", "wheel"],
};
const guest = String.raw`
let currentUrl = __initialUrl;
function serializable(value) {
  const wrappers = new WeakSet();
  return JSON.stringify(value, function(_, item) {
    if (wrappers.has(this)) return item;
    if (item === undefined) return { "$t3BrowserUndefined": true };
    if (item instanceof RegExp) return { "$t3BrowserPattern": [item.source, item.flags] };
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const keys = Object.keys(item);
      if (keys.length === 1 && ["$t3BrowserUndefined", "$t3BrowserPattern", "$t3BrowserObject"].includes(keys[0])) {
        const wrapper = { "$t3BrowserObject": item };
        wrappers.add(wrapper);
        return wrapper;
      }
    }
    return item;
  });
}
async function invoke(scope, name, args, steps = []) {
  try {
    const answer = JSON.parse(await __invoke(serializable({ scope, name, args, steps })));
    currentUrl = answer.url;
    return answer.value;
  } catch (error) {
    throw typeof error === "string" ? new Error(error) : error;
  }
}

function locator(steps) {
  const target = Object.fromEntries(${JSON.stringify(browserOperations.locator)}.map(name => [
    name, (...args) => invoke("locator", name, args, steps),
  ]));
  for (const name of ${JSON.stringify(browserLocatorTransforms)}) {
    target[name] = (...args) => locator([...steps, { name, args }]);
  }
  for (const name of ["evaluate", "evaluateAll"]) {
    target[name] = (callback, argument, options) => {
      if (typeof callback !== "function") throw new TypeError("locator." + name + " expects a function.");
      return invoke("locator", name, [Function.prototype.toString.call(callback), argument, options], steps);
    };
  }
  target.dblclick = (options) => target.click({ ...options, clickCount: 2 });
  target.isHidden = async () => !(await target.isVisible());
  target.all = async () => {
    const count = await target.count();
    if (count > 256) throw new Error("locator.all() matched more than 256 elements. Use count() and nth() in windows.");
    return Array.from({ length: count }, (_, index) => target.nth(index));
  };
  return Object.freeze(target);
}

const page = Object.fromEntries(${JSON.stringify(browserOperations.page)}.map(name =>
  [name, (...args) => invoke("page", name, args)]
));
for (const name of ${JSON.stringify(browserQueries)}) page[name] = (...args) => locator([{ name, args }]);
for (const name of ["goto", "reload", "goBack", "goForward"]) {
  page[name] = async (...args) => {
    const meta = await invoke("page", name, args);
    if (!meta) return null;
    return Object.freeze({
      url: () => meta.url,
      status: () => meta.status,
      ok: () => meta.status >= 200 && meta.status <= 299,
      statusText: () => meta.statusText,
    });
  };
}
page.url = () => currentUrl;
page.waitForSelector = async (selector, options) => {
  const target = page.locator(selector).first();
  await target.waitFor(options);
  return options?.state === "hidden" || options?.state === "detached" ? null : target;
};
page.evaluate = (expression, argument) => invoke("page", "evaluate", [
  typeof expression === "function",
  typeof expression === "function" ? Function.prototype.toString.call(expression) : expression,
  argument,
]);
page.keyboard = Object.freeze(Object.fromEntries(${JSON.stringify(browserOperations.keyboard)}.map(name =>
  [name, (...args) => invoke("keyboard", name, args)]
)));
let mousePosition = [0, 0];
page.mouse = Object.freeze({
  async move(x, y, ...args) {
    await invoke("mouse", "move", [x, y, ...args]);
    mousePosition = [x, y];
  },
  async click(x, y, ...args) {
    await invoke("mouse", "click", [x, y, ...args]);
    mousePosition = [x, y];
  },
  wheel(dx, dy) {
    return invoke("mouse", "wheel", [dx, dy, ...mousePosition]);
  },
});
const context = Object.freeze({ pages: () => [page] });
const browser = Object.freeze({ contexts: () => [context], isConnected: () => true });
page.context = () => context;
Object.freeze(page);
`;

// Inline trusted worker source also works in bundles and Electron's asar archives.
export const stagehandCodeWorker = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { newQuickJSWASMModuleFromVariant } = require(workerData.core);
const variant = require(workerData.variant).default;

(async () => {
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const vm = quickjs.newContext();
  const runtime = vm.runtime;
  runtime.setMemoryLimit(24 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let cpuRemaining = 1000;
  let started = performance.now();
  runtime.setInterruptHandler(() => performance.now() - started >= cpuRemaining);
  const charged = (work) => {
    started = performance.now();
    try {
      return work();
    } finally {
      cpuRemaining -= performance.now() - started;
    }
  };

  let sequence = 0;
  const pending = new Map();
  vm.newString(workerData.url).consume(handle => vm.setProp(vm.global, "__initialUrl", handle));
  vm.newFunction("__invoke", (payload) => {
    // The facade serializes calls. A queued action could run after its concurrent wait fails.
    if (pending.size) throw new Error("Await each browser command before starting another.");
    const serialized = vm.getString(payload);
    if (serialized.length > 128 * 1024 || sequence >= 128)
      throw new Error("Browser run exceeded its command budget.");
    const id = ++sequence;
    const answer = vm.newPromise();
    pending.set(id, answer);
    parentPort.postMessage({ type: "call", id, payload: serialized });
    return answer.handle;
  }).consume(handle => vm.setProp(vm.global, "__invoke", handle));

  parentPort.on("message", ({ id, response, error }) => {
    const answer = pending.get(id);
    if (!answer) return;
    pending.delete(id);
    try {
      charged(() => {
        if (error === undefined)
          vm.newString(response).consume(handle => answer.resolve(handle));
        else
          vm.newString(error).consume(handle => answer.reject(handle));
        vm.unwrapResult(runtime.executePendingJobs());
      });
    } catch (cause) {
      parentPort.postMessage({ type: "error", message: String(cause).slice(0, 2000) });
    }
  });

  const source = "(async () => {\n" + ${JSON.stringify(guest)} +
    "\nconst value = await (async () => {\n" + workerData.code +
    "\n})();\nreturn JSON.stringify(value === undefined ? null : value);\n})();";
  const handle = charged(() => vm.unwrapResult(vm.evalCode(source)));
  const promise = vm.resolvePromise(handle);
  handle.dispose();
  charged(() => vm.unwrapResult(runtime.executePendingJobs()));
  const result = vm.unwrapResult(await promise).consume(value => vm.getString(value));
  if (result.length > 128 * 1024) throw new Error("Return less browser data (128 KiB limit).");
  parentPort.postMessage({ type: "result", result });
})().catch(error => parentPort.postMessage({
  type: "error",
  message: (typeof error === "string" ? error : error.message || String(error)).slice(0, 2000),
}));
`;
