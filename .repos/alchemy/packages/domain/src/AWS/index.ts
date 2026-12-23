/**
 * A Domain on AWS: a Vault's keys stored in DynamoDB and wrapped under KMS,
 * and receipts signed with keys KMS wraps, or inside KMS.
 *
 * @module
 */
export { DynamoKeyStore } from "./DynamoKeyStore.ts";
export { KmsKeyWrap } from "./KmsKeyWrap.ts";
export { KmsMacReceiptKey } from "./KmsMacReceiptKey.ts";
export { KmsReceiptKey, type KmsReceiptKeyOptions } from "./KmsReceiptKey.ts";
