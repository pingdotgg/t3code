(() => {
  const clipboard = globalThis.Clipboard?.prototype;
  const writeText = clipboard?.writeText;
  const reject = Promise.reject.bind(Promise);
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Report = CustomEvent;
  const report = (type, text) => {
    try {
      Reflect.apply(dispatch, globalThis, [new Report(type, { detail: text })]);
    } catch {}
  };
  if (typeof writeText === "function") {
    clipboard.writeText = new Proxy(writeText, {
      apply(target, self, args) {
        if (args.length > 0) {
          let text;
          try {
            text = `${args[0]}`;
          } catch (error) {
            return reject(error);
          }
          report("__writeEvent__", text);
          args[0] = text;
        }
        return Reflect.apply(target, self, args);
      },
    });
  }
  const transfer = globalThis.DataTransfer?.prototype;
  const getData = transfer?.getData;
  let copying = null;
  for (const type of ["copy", "cut"]) {
    addEventListener(
      type,
      (event) => {
        if (event.isTrusted) copying = event;
      },
      true,
    );
  }
  const reportData = (data) => {
    if (copying?.eventPhase && copying.clipboardData === data)
      report("__dataEvent__", Reflect.apply(getData, data, ["text/plain"]));
  };
  for (const method of ["setData", "clearData"]) {
    const changeData = transfer?.[method];
    if (typeof changeData !== "function" || typeof getData !== "function") continue;
    transfer[method] = new Proxy(changeData, {
      apply(target, self, args) {
        const result = Reflect.apply(target, self, args);
        reportData(self);
        return result;
      },
    });
  }
  const owners = new WeakMap();
  const items = transfer && Object.getOwnPropertyDescriptor(transfer, "items");
  if (typeof items?.get === "function") {
    Object.defineProperty(transfer, "items", {
      ...items,
      get: new Proxy(items.get, {
        apply(target, self, args) {
          const list = Reflect.apply(target, self, args);
          owners.set(list, self);
          return list;
        },
      }),
    });
  }
  const itemList = globalThis.DataTransferItemList?.prototype;
  for (const method of ["add", "remove", "clear"]) {
    const changeItems = itemList?.[method];
    if (typeof changeItems !== "function" || typeof getData !== "function") continue;
    itemList[method] = new Proxy(changeItems, {
      apply(target, self, args) {
        const result = Reflect.apply(target, self, args);
        const owner = owners.get(self);
        if (owner) reportData(owner);
        return result;
      },
    });
  }
})();
