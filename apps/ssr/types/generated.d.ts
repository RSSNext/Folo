// scripts/generate-font-data.ts writes it when the server or the Worker is built, so a fresh checkout
// does not have it.
declare module "*/.generated/fonts-data" {
  const fonts: Record<string, string>
  export default fonts
}
