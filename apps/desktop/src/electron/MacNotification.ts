/**
 * Electron removes its own delivered notifications while it exits. macOS keeps one posted like
 * this in Notification Center, and a click on it opens the app again.
 */
export const postMacNotification = (title: string, body: string): Promise<void> =>
  import("ffi-rs").then(({ DataType, load, open }) => {
    const library = "t3-macos-objective-c";
    open({ library, path: "/usr/lib/libobjc.A.dylib" });
    const call = (funcName: string, ...args: ReadonlyArray<bigint | string>) =>
      load({
        library,
        funcName,
        retType: DataType.BigInt,
        paramsType: args.map((arg) =>
          typeof arg === "string" ? DataType.String : DataType.BigInt,
        ),
        paramsValue: [...args],
      }).valueOf();
    const send = (receiver: bigint, selector: string, ...args: ReadonlyArray<bigint | string>) =>
      call("objc_msgSend", receiver, call("sel_registerName", selector), ...args);
    const classNamed = (name: string) => call("objc_getClass", name);
    const string = (value: string) => send(classNamed("NSString"), "stringWithUTF8String:", value);

    const nil = 0n;
    const content = send(classNamed("UNMutableNotificationContent"), "new");
    send(content, "setTitle:", string(title));
    send(content, "setBody:", string(body));
    const request = send(
      classNamed("UNNotificationRequest"),
      "requestWithIdentifier:content:trigger:",
      string("t3code-finished-in-background"),
      content,
      nil,
    );
    send(
      send(classNamed("UNUserNotificationCenter"), "currentNotificationCenter"),
      "addNotificationRequest:withCompletionHandler:",
      request,
      nil,
    );
    send(content, "release");
  });
