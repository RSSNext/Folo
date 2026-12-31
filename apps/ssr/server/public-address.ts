import type { LookupAddress } from "node:dns"
import { lookup } from "node:dns"
import type { LookupFunction } from "node:net"
import { BlockList, isIP } from "node:net"

// https://www.iana.org/assignments/iana-ipv4-special-registry
const notPublicV4 = new BlockList()
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  notPublicV4.addSubnet(network, prefix, "ipv4")
}

// Only 2000::/3 is on the internet, without the parts that stand for something else, as 2002::/16
// does for IPv4 addresses: https://www.iana.org/assignments/iana-ipv6-special-registry
const globalV6 = new BlockList()
globalV6.addSubnet("2000::", 3, "ipv6")
const notPublicV6 = new BlockList()
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notPublicV6.addSubnet(network, prefix, "ipv6")
}

export const isPublicAddress = (address: string) =>
  isIP(address) === 4
    ? !notPublicV4.check(address, "ipv4")
    : isIP(address) === 6 && globalV6.check(address, "ipv6") && !notPublicV6.check(address, "ipv6")

export class NotPublicError extends Error {
  override name = "NotPublicError"
}

/**
 * Resolves a name for a connection. The addresses are checked here and not before, as a name may
 * point somewhere else by the time of the connection.
 */
export const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, found: LookupAddress[]) => {
    if (error) return callback(error, [])

    const addresses = found.filter(({ address }) => isPublicAddress(address))
    if (addresses.length === 0) {
      return callback(new NotPublicError(`${hostname} is not on the internet`), [])
    }
    if (options.all) return callback(null, addresses)
    callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}
