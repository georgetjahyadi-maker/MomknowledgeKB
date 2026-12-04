import dns from "dns/promises";
import net from "net";

const BLOCKED_CIDRS_V4 = [
  { start: ip2long("0.0.0.0"), end: ip2long("0.255.255.255") },
  { start: ip2long("10.0.0.0"), end: ip2long("10.255.255.255") },
  { start: ip2long("100.64.0.0"), end: ip2long("100.127.255.255") },
  { start: ip2long("127.0.0.0"), end: ip2long("127.255.255.255") },
  { start: ip2long("169.254.0.0"), end: ip2long("169.254.255.255") },
  { start: ip2long("172.16.0.0"), end: ip2long("172.31.255.255") },
  { start: ip2long("192.168.0.0"), end: ip2long("192.168.255.255") },
  { start: ip2long("198.18.0.0"), end: ip2long("198.19.255.255") },
  { start: ip2long("240.0.0.0"), end: ip2long("255.255.255.255") },
];

function ip2long(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

function isBlockedIPv4(ip: string): boolean {
  const long = ip2long(ip);
  return BLOCKED_CIDRS_V4.some((cidr) => long >= cidr.start && long <= cidr.end);
}

function isBlockedIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/^::ffff:/, "");

  if (net.isIPv4(normalized)) {
    return isBlockedIPv4(normalized);
  }

  if (normalized === "::1") return true;
  if (normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe80")) return true;
  if (normalized.startsWith("fec0")) return true;
  if (normalized.startsWith("ff")) return true;

  return false;
}

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

export async function assertSafeUrl(urlStr: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new SsrfError(`Invalid URL: ${urlStr}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfError(`Only http/https URLs are allowed`);
  }

  const hostname = parsed.hostname;

  if (net.isIPv4(hostname)) {
    if (isBlockedIPv4(hostname)) {
      throw new SsrfError(`URL targets a private/reserved IP address`);
    }
    return;
  }

  if (net.isIPv6(hostname)) {
    if (isBlockedIPv6(hostname)) {
      throw new SsrfError(`URL targets a private/reserved IPv6 address`);
    }
    return;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SsrfError(`Could not resolve hostname: ${hostname}`);
  }

  if (addresses.length === 0) {
    throw new SsrfError(`No addresses resolved for hostname: ${hostname}`);
  }

  for (const { address, family } of addresses) {
    if (family === 4 && isBlockedIPv4(address)) {
      throw new SsrfError(`URL resolves to a private/reserved IPv4 address (${address})`);
    }
    if (family === 6 && isBlockedIPv6(address)) {
      throw new SsrfError(`URL resolves to a private/reserved IPv6 address (${address})`);
    }
  }
}

// Offline callers can pin the vetted addresses to the connection's DNS lookup.
const additionalRanges = new net.BlockList();
for (const [address, bits] of [
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4],
] as const) additionalRanges.addSubnet(address, bits, "ipv4");

const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) additionalRanges.addSubnet(address, bits, "ipv6");

export async function resolvePublicAddresses(hostname: string): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const host = hostname.replace(/^\[|\]$/g, "");
  const literal = net.isIP(host);
  const addresses = literal ? [{ address: host, family: literal }] : await dns.lookup(host, { all: true });
  if (!addresses.length) throw new SsrfError(`No addresses resolved for hostname: ${hostname}`);
  return addresses.map(({ address, family }) => {
    if (family === 4 && !isBlockedIPv4(address) && !additionalRanges.check(address, "ipv4")) {
      return { address, family };
    }
    if (family === 6 && globalV6.check(address, "ipv6") && !additionalRanges.check(address, "ipv6")) {
      return { address, family };
    }
    throw new SsrfError(`URL resolves to a private/reserved address (${address})`);
  });
}
