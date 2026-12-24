import { AppState } from "react-native";
import { scheduleOnUI } from "react-native-worklets";

function collectUiRuntimeGarbage() {
  "worklet";
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") gc();
}

/**
 * iOS memory warnings collect only RN's heap; collect worklets too to release shadow nodes and
 * serializables. Android sends JS no memory warning, and the idle worklet runtime allocates too
 * little to collect on its own, so leaving the app collects it as well.
 */
export function installUiRuntimeMemoryWarningGc(): () => void {
  const collect = () => scheduleOnUI(collectUiRuntimeGarbage);
  const warning = AppState.addEventListener("memoryWarning", collect);
  const leave = AppState.addEventListener("change", (state) => {
    if (state === "background") collect();
  });
  return () => {
    warning.remove();
    leave.remove();
  };
}
