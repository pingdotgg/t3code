import { getMessages, initializeGT } from "gt-react-native/testing";

import chineseCatalog from "./translations/zh.json";

export async function chineseTestMessages() {
  initializeGT({ defaultLocale: "en", locale: "zh", translations: { zh: chineseCatalog } });
  const resolve = await getMessages();
  initializeGT({ defaultLocale: "en" });
  return resolve;
}
