/**
 * A Domain on Google Cloud: a Vault's keys stored in Firestore and wrapped
 * under Cloud KMS, and receipts signed with keys Cloud KMS wraps, or inside
 * Cloud KMS.
 *
 * @module
 */
export { FirestoreKeyStore, type FirestoreKeyStoreOptions } from "./FirestoreKeyStore.ts";
export { KmsKeyWrap } from "./KmsKeyWrap.ts";
export { KmsMacReceiptKey } from "./KmsMacReceiptKey.ts";
export { KmsReceiptKey, type KmsReceiptKeyOptions } from "./KmsReceiptKey.ts";
