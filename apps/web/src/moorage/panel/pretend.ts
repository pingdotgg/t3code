/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { toastManager } from "~/components/ui/toast";

/** Stands in for anything the prototype can't do yet. */
export const pretend = (title: string) =>
  toastManager.add({ type: "success", title, description: "Prototype: nothing is saved yet." });
