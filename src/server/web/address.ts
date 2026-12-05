// Which IP addresses the assistant's web reads may connect to: public unicast only. Everything a page could use to reach
// this computer, magpie's admin API, this plugin's service or the local network is refused, IPv4 and IPv6 alike,
// including IPv6 forms that carry an IPv4 address (mapped, compatible, NAT64, 6to4).

import net from "node:net";

/** IPv4 ranges that are not the public internet, with why, as [first octets, prefix length, reason]. */
const V4_BLOCKED: readonly [readonly number[], number, string][] = [
  [[0], 8, "this network"],
  [[10], 8, "private"],
  [[100, 64], 10, "shared address space (CGNAT)"],
  [[127], 8, "loopback"],
  [[169, 254], 16, "link-local (cloud metadata)"],
  [[172, 16], 12, "private"],
  [[192, 0, 0], 24, "IETF protocol assignments"],
  [[192, 0, 2], 24, "documentation"],
  [[192, 88, 99], 24, "6to4 relay"],
  [[192, 168], 16, "private"],
  [[198, 51, 100], 24, "documentation"],
  [[203, 0, 113], 24, "documentation"],
  [[224], 4, "multicast"],
  [[240], 4, "reserved"],
];

// 198.18.0.0/15 (benchmarking) is let through: proxies with fake-IP DNS (Clash, Surge, sing-box) answer every name with
// an address there, which their own network interface takes, so refusing it would refuse every page behind them.

/**
 * Cloud metadata services on public addresses, which the ranges above do not cover: Azure's wire server and Alibaba
 * Cloud's metadata (the latter is in CGNAT space too).
 */
const V4_METADATA = new Set(["168.63.129.16", "100.100.100.200"]);

const v4Bytes = (ip: string): number[] => ip.split(".").map(Number);

function inV4(bytes: readonly number[], first: readonly number[], prefix: number): boolean {
  let bits = prefix;
  for (let i = 0; i < 4 && bits > 0; i++) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[i] & mask) !== ((first[i] ?? 0) & mask)) return false;
    bits -= 8;
  }
  return true;
}

function blockedV4(ip: string): string | null {
  if (V4_METADATA.has(ip)) return "cloud metadata";
  const bytes = v4Bytes(ip);
  for (const [first, prefix, why] of V4_BLOCKED) if (inV4(bytes, first, prefix)) return why;
  return null;
}

/** An IPv6 address as its 16 bytes; a dotted IPv4 tail is read as its last 4. Assumes net.isIPv6(ip). */
function v6Bytes(ip: string): number[] {
  let s = ip.replace(/%.*$/, "");
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    tail.push(...v4Bytes(dotted[1]));
    s = `${s.slice(0, dotted.index)}0:0`;
  }
  const [head, rest] = s.split("::");
  const groups = (part: string | undefined) => (part ? part.split(":").filter(Boolean) : []);
  const h = groups(head);
  const r = groups(rest);
  const all = rest === undefined ? h : [...h, ...Array(8 - h.length - r.length).fill("0"), ...r];
  const bytes = all.flatMap((g) => {
    const n = Number.parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

const zeros = (b: readonly number[], from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);

const v4Of = (b: readonly number[], at: number): string => b.slice(at, at + 4).join(".");

function blockedV6(ip: string): string | null {
  const b = v6Bytes(ip);
  if (b.length !== 16) return "not an address";
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, which takes in :: and ::1) are read as the IPv4 address.
  if (zeros(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return blockedV4(v4Of(b, 12));
  if (zeros(b, 0, 12)) return zeros(b, 12, 15) && b[15] <= 1 ? "loopback or unspecified" : blockedV4(v4Of(b, 12));
  // NAT64 (64:ff9b::/96) reaches the IPv4 address it carries; 64:ff9b:1::/48 is for local use.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    return zeros(b, 4, 12) ? blockedV4(v4Of(b, 12)) : "local NAT64";
  }
  // 6to4 (2002::/16) carries an IPv4 address in its next 4 bytes.
  if (b[0] === 0x20 && b[1] === 0x02) return blockedV4(v4Of(b, 2));
  // Only global unicast (2000::/3) is public: this leaves out unique local (fc00::/7, AWS metadata's fd00:ec2::254),
  // link-local (fe80::/10), site-local, multicast (ff00::/8) and the discard prefix.
  if ((b[0] & 0xe0) !== 0x20) return "not a public IPv6 address";
  // 2001::/23 holds Teredo and the IETF's assignments, 2001:db8::/32 is documentation, 3fff::/20 too.
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] < 0x02) return "IETF protocol assignments";
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return "documentation";
  if (b[0] === 0x3f && b[1] === 0xff && b[2] < 0x10) return "documentation";
  return null;
}

/** Why `ip` may not be connected to, or null when it is a public unicast address. Anything not an IP is refused. */
export function blockedAddress(ip: string): string | null {
  const s = ip.replace(/^\[|\]$/g, "");
  if (net.isIPv4(s)) return blockedV4(s);
  if (net.isIPv6(s)) return blockedV6(s);
  return "not an IP address";
}
