import { makeKinBillsHooks } from "@t3tools/client-runtime/kin/react/kinBillsHooks";

import { kinHookApp } from "./kinHookApp";
import { useKinPagedList } from "./useKinWork";

export const {
  useKinBillBatches,
  useKinBillBatchesList,
  useKinBillBatch,
  useKinBillActions,
  useKinBillFix,
  useKinBillsAdd,
  useKinBillCardKeep,
  useKinBillReader,
  useKinCanScanBills,
} = makeKinBillsHooks(kinHookApp, { useKinPagedList });
