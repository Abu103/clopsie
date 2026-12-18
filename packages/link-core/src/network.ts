/** Dependency-free IPv4/interface helpers shared by discovery sources and diagnostics. */

import { networkInterfaces } from "node:os";
import type { LocalInterfaceInfo } from "./discovery.js";

export const LIMITED_BROADCAST_ADDRESS = "255.255.255.255";

export function parseIpv4(address: string): [number, number, number, number] | null {
  const parts = address.trim().split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function ipv4ToInt(address: string): number | null {
  const parsed = parseIpv4(address);
  if (!parsed) return null;
  return ((parsed[0] << 24) | (parsed[1] << 16) | (parsed[2] << 8) | parsed[3]) >>> 0;
}

export function intToIpv4(value: number): string {
  const n = value >>> 0;
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

export function broadcastAddressFor(address: string, netmask?: string): string | null {
  const addr = ipv4ToInt(address);
  const mask = netmask ? ipv4ToInt(netmask) : null;
  if (addr === null || mask === null) return null;
  return intToIpv4((addr | (~mask >>> 0)) >>> 0);
}

export function listLocalInterfaces(): LocalInterfaceInfo[] {
  const results: LocalInterfaceInfo[] = [];
  const interfaces = networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      results.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        family: "IPv4",
        internal: entry.internal,
        mac: entry.mac,
      });
    }
  }
  return results;
}

/** Directed subnet broadcasts for non-internal IPv4 interfaces plus 255.255.255.255. */
export function computeBroadcastAddresses(interfaces: readonly LocalInterfaceInfo[]): string[] {
  const addresses = new Set<string>();
  for (const entry of interfaces) {
    if (entry.internal) continue;
    if (entry.family && entry.family !== "IPv4" && entry.family !== "4") continue;
    if (!parseIpv4(entry.address)) continue;
    const broadcast = broadcastAddressFor(entry.address, entry.netmask);
    if (broadcast) addresses.add(broadcast);
  }
  addresses.add(LIMITED_BROADCAST_ADDRESS);
  return [...addresses];
}

export function isIpv4InCidr(address: string, base: string, prefixBits: number): boolean {
  const addr = ipv4ToInt(address);
  const network = ipv4ToInt(base);
  if (addr === null || network === null || prefixBits < 0 || prefixBits > 32) return false;
  if (prefixBits === 0) return true;
  const mask = (0xffffffff << (32 - prefixBits)) >>> 0;
  return ((addr & mask) >>> 0) === ((network & mask) >>> 0);
}

export function isTailscaleAddress(address: string): boolean {
  return isIpv4InCidr(address, "100.64.0.0", 10);
}

const VPN_INTERFACE_RE = /(^|[-_\s])(tailscale|ts\d|wg|wireguard|tun|tap|utun|vpn|ppp|nordlynx|mullvad|zerotier|zt)([-_\s\d]|$)/i;

export function isVpnInterfaceName(name: string): boolean {
  return VPN_INTERFACE_RE.test(name);
}

/**
 * Normalize a socket remote address for use as a persisted peer endpoint.
 * IPv4-mapped IPv6 addresses (`::ffff:192.0.2.10` or `::ffff:c000:20a`) are
 * converted to plain dotted IPv4; bracketed IPv6 values lose their brackets.
 */
export function normalizeRemoteAddress(address: string | undefined): string | undefined {
  if (typeof address !== "string") return undefined;
  let host = address.trim();
  if (host === "") return undefined;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "") return undefined;
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mappedDotted) return mappedDotted[1];
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16);
    const low = Number.parseInt(mappedHex[2], 16);
    return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
  }
  return host;
}
