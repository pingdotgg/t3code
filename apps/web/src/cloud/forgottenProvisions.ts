import { createForgottenProvisionStore } from "@t3tools/client-runtime/cloud";

import { localProvisionStorage } from "./provisionStorage";

export const forgottenProvisions = createForgottenProvisionStore(localProvisionStorage);
