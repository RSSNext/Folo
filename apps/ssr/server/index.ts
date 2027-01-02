// One file to start with for all that runs: the server, the processes that help it, and the thread in
// one of them that draws the pictures
const [, , part] = process.argv

if (part === "drawing") {
  await import("./drawing-thread")
} else if (part === "pages" || part === "pictures") {
  const { runHelper } = await import("./helper-process")
  runHelper(part)
} else {
  await import("./main")
}

export {}
