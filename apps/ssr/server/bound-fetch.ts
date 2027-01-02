interface Limits {
  /** Milliseconds until an answer has to be there, all of it */
  timeLimit: number
  /** Bytes */
  sizeLimit: number
}

/**
 * Two megabytes are some 3,000 subscriptions of a profile. The largest profile among those that people
 * link to had 500.
 */
export const API_LIMITS: Limits = { timeLimit: 6_000, sizeLimit: 2 * 1024 * 1024 }

/**
 * Has everything in this process ask the API with a deadline, and read only as much of an answer as a
 * page can hold. How long an answer takes and how large it is depends on what people follow and write.
 * A page for which that is too much comes without its content, as it does whenever the API fails, and
 * the browser then asks for the content itself.
 */
export const boundFetch = ({ timeLimit, sizeLimit }: Limits) => {
  const { fetch } = globalThis

  globalThis.fetch = async (input, init) => {
    const deadline = AbortSignal.timeout(timeLimit)
    const response = await fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    })

    let size = 0
    const body = response.body?.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          size += chunk.byteLength
          if (size > sizeLimit) throw new RangeError(`An answer has more than ${sizeLimit} bytes`)
          controller.enqueue(chunk)
        },
      }),
    )
    return new Response(body, response)
  }
}
