import { createCheckoutMemory } from "@follow/utils/upgrade"

import { kv } from "@/src/lib/kv"

export const checkoutMemory = createCheckoutMemory({
  get: (key) => kv.getSync(key),
  set: (key, value) => kv.setSync(key, value),
  remove: (key) => kv.deleteSync(key),
})
