import { lookup } from "node:dns"

import { describe, expect, it, vi } from "vitest"

import { isPublicAddress, lookupPublic, NotPublicError } from "./public-address"

vi.mock("node:dns", () => ({ lookup: vi.fn() }))

describe("isPublicAddress", () => {
  it.each([
    "1.1.1.1",
    "100.63.255.255",
    "172.15.0.1",
    "172.32.0.1",
    "192.167.0.1",
    "223.255.255.255",
    "2606:4700:4700::1111",
    "2a00:1450:4001:81b::200e",
  ])("takes %s", (address) => {
    expect(isPublicAddress(address)).toBe(true)
  })

  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:10.0.0.1",
    "::ffff:1.1.1.1",
    "64:ff9b::a00:1",
    "2001::1",
    "2001:db8::1",
    "2002:a00:1::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "localhost",
    "",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false)
  })
})

describe("lookupPublic", () => {
  const resolveTo = (...addresses: string[]) => {
    vi.mocked(lookup).mockImplementation(((_: string, __: object, callback: Function) => {
      callback(
        null,
        addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
      )
    }) as never)
  }
  const find = (all: boolean) =>
    new Promise<unknown>((resolve, reject) => {
      lookupPublic("example.com", { all }, (error, address, family) => {
        if (error) reject(error)
        else resolve(all ? address : [address, family])
      })
    })

  it("leaves out the addresses that are not on the internet", async () => {
    resolveTo("10.0.0.1", "1.1.1.1", "::1", "2606:4700:4700::1111")

    expect(await find(true)).toEqual([
      { address: "1.1.1.1", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ])
    expect(await find(false)).toEqual(["1.1.1.1", 4])
  })

  it("fails for a name that only points inside", async () => {
    resolveTo("127.0.0.1", "::1")
    await expect(find(true)).rejects.toThrow(NotPublicError)
    await expect(find(false)).rejects.toThrow(NotPublicError)
  })
})
