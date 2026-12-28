import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import net from "node:net";

/**
 * SSRF protection.
 *
 *  - Every resolved address is checked against private / loopback / link-
 *    local / reserved / multicast ranges, for IPv4, IPv6, and IPv4 embedded in
 *    IPv6 (mapped, NAT64, 6to4).
 *  - The check happens again *at connect time* through a pinned DNS lookup
 *    on the undici dispatcher, so DNS rebinding between check and connect
 *    cannot reach an internal address.
 *  - Redirects are followed manually, re-validating every hop.
 *  - Response bodies are size-capped.
 */

const V4_BLOCKED: Array<[string, number]> = [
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
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const V6_BLOCKED: Array<[string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const blockList = new net.BlockList();
for (const [a, p] of V4_BLOCKED) blockList.addSubnet(a, p, "ipv4");
for (const [a, p] of V6_BLOCKED) blockList.addSubnet(a, p, "ipv6");

/** Expand an IPv6 address into its 8 16-bit groups. */
function expandV6(ip: string): number[] | null {
  let addr = ip.split("%")[0]!.toLowerCase();
  // Trailing dotted IPv4 (e.g. ::ffff:127.0.0.1)
  const v4tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    const p = v4tail[1]!.split(".").map(Number);
    addr = addr.slice(0, -v4tail[1]!.length) +
      ((p[0]! << 8) | p[1]!).toString(16) + ":" + ((p[2]! << 8) | p[3]!).toString(16);
  }
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  if (tail === undefined && h.length !== 8) return null;
  const fill = 8 - h.length - t.length;
  if (fill < 0) return null;
  const groups = [...h, ...Array(tail !== undefined ? fill : 0).fill("0"), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function v4FromGroups(hi: number, lo: number): string {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
}

export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, "ipv4");
  if (family !== 6) return true; // not an IP: refuse
  if (blockList.check(ip, "ipv6")) return true;
  const g = expandV6(ip);
  if (!g) return true;
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedAddress(v4FromGroups(g[6]!, g[7]!));
  }
  // NAT64 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isBlockedAddress(v4FromGroups(g[6]!, g[7]!));
  }
  // 6to4 2002:AABB:CCDD::/16 embeds an IPv4 address
  if (g[0] === 0x2002) return isBlockedAddress(v4FromGroups(g[1]!, g[2]!));
  return false;
}

function privateAllowed(): boolean {
  // Test/local tooling may opt into private access. Never in production.
  return process.env.ALLOW_PRIVATE_NETWORK === "true" && process.env.NODE_ENV !== "production";
}

export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Blocked protocol: ${url.protocol}`);
  }
  if (url.username || url.password) throw new Error("Credentials in URL are not allowed");
  if (privateAllowed()) return url;

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new Error(`Blocked IP: ${host}`);
    return url;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new Error(`Blocked host: ${host}`);
  }
  let addresses: string[];
  try {
    addresses = (await lookup(host, { all: true })).map((r) => r.address);
  } catch {
    throw new Error("DNS resolution failed");
  }
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new Error(`Blocked address for ${host}`);
  }
  return url;
}

// ---------- pinned dispatcher (connect-time re-check) ----------
type LookupCb = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

function safeLookup(hostname: string, options: { all?: boolean }, cb: LookupCb): void {
  dnsLookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err, "");
    const list = addrs as Array<{ address: string; family: number }>;
    if (!privateAllowed() && (list.length === 0 || list.some((a) => isBlockedAddress(a.address)))) {
      return cb(Object.assign(new Error(`Blocked address for ${hostname}`), { code: "EBLOCKED" }), "");
    }
    if (options?.all) return cb(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
let pinnedPromise: Promise<FetchFn> | null = null;
/** undici's fetch bound to an Agent whose DNS lookup re-validates addresses.
 *  On runtimes without undici (e.g. Workers) we fall back to the global fetch
 *  with check-before-connect only. */
export async function getPinnedFetch(): Promise<FetchFn> {
  if (!pinnedPromise) {
    pinnedPromise = import("undici")
      .then(({ Agent, fetch: ufetch }) => {
        const dispatcher = new Agent({ connect: { lookup: safeLookup as never } });
        return ((url: string, init: RequestInit) =>
          ufetch(url, { ...(init as object), dispatcher } as never) as unknown as Promise<Response>) as FetchFn;
      })
      .catch(() => ((url: string, init: RequestInit) => fetch(url, init)) as FetchFn);
  }
  return pinnedPromise;
}

export interface SafeFetchOptions extends Omit<RequestInit, "redirect"> {
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Called before following a redirect to a different origin; return the
   *  headers to send to the new origin (e.g. with secrets stripped). */
  onCrossOriginRedirect?: (from: URL, to: URL, headers: Headers) => Headers | null;
}

export interface SafeResponse {
  status: number;
  headers: Headers;
  url: string;
  text: string;
  /** Raw body bytes (same content as `text`, undecoded). */
  bytes: Uint8Array;
  truncated: boolean;
}

/** fetch() with SSRF checks on every hop, a pinned connect-time lookup, a
 *  timeout and a response size cap. */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const doFetch = await getPinnedFetch();
  let url = await assertSafeUrl(rawUrl);
  let headers = new Headers(opts.headers);
  let method = opts.method ?? "GET";
  let body = opts.body;

  for (let hop = 0; ; hop++) {
    const { maxRedirects: _a, maxBytes: _b, timeoutMs: _c, onCrossOriginRedirect: _d, ...init } = opts;
    const res = await doFetch(url.href, {
      ...init,
      method,
      body,
      headers,
      redirect: "manual",
      signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= maxRedirects) throw new Error("Too many redirects");
      const next = await assertSafeUrl(new URL(res.headers.get("location")!, url).href);
      if (next.origin !== url.origin) {
        const replaced = opts.onCrossOriginRedirect
          ? opts.onCrossOriginRedirect(url, next, headers)
          : (() => { const h = new Headers(headers); h.delete("authorization"); h.delete("cookie"); return h; })();
        if (!replaced) throw new Error(`Refusing cross-origin redirect to ${next.origin}`);
        headers = replaced;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      await res.body?.cancel();
      url = next;
      continue;
    }

    const { text, bytes, truncated } = await readCapped(res, maxBytes);
    return { status: res.status, headers: res.headers, url: url.href, text, bytes, truncated };
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { text: "", bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(Buffer.concat(chunks));
  return { text: new TextDecoder().decode(bytes), bytes, truncated };
}
