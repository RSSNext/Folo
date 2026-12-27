/**
 * Works on what it is given in turn, on so many at a time. Leaves out what nobody waits for any more,
 * and goes on after one that fails.
 */
export const createQueue = <T extends { until: number }>(
  atWork: number,
  workOn: (item: T) => Promise<void>,
) => {
  const waiting: T[] = []
  let working = 0

  const workOnNext = async () => {
    if (working >= atWork) return
    let next = waiting.shift()
    while (next && next.until < Date.now()) next = waiting.shift()
    if (!next) return

    working++
    try {
      await workOn(next)
    } catch (error) {
      console.error("Work on a request failed", error)
    }
    working--
    void workOnNext()
  }

  return (item: T) => {
    waiting.push(item)
    void workOnNext()
  }
}
