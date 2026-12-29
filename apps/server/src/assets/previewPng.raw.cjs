// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");
const requireFromServer = createRequire(workerData.serverUrl);
const { PNG } = requireFromServer("playwright-core/lib/utilsBundle");
const { iso, utils } = requireFromServer("playwright-core/lib/coreBundle");
const image = PNG.sync.read(Buffer.from(workerData.png));
const scale = Math.min(1, 1080 / image.width);
const size = { width: image.width * scale, height: image.height * scale };
parentPort.postMessage(utils.encodeWebp(iso.scaleImageToSize(image, size), { quality: 45 }));
