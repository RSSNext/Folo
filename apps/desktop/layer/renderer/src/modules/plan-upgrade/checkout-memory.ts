import { createCheckoutMemory } from "@follow/utils/upgrade"

export const checkoutMemory = createCheckoutMemory({
  get: (key) => localStorage.getItem(key),
  set: (key, value) => localStorage.setItem(key, value),
  remove: (key) => localStorage.removeItem(key),
})
