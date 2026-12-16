import * as Domain from "@alchemy.run/domain";

/**
 * Signs each command's receipt, so a customer the read refuses now can wait
 * for the write that lets them in. Made on the first deploy and kept in the
 * Stack's state.
 */
export const ReceiptKeyLive = Domain.SecretReceiptKey("ReceiptKey");
