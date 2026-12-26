import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const ipv4Ranges = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  ipv4Ranges.addSubnet(network, prefix, "ipv4");
}

const ipv6Ranges = new BlockList();
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  // IPv4-compatible (::127.0.0.1) and IPv4-mapped (::ffff:7f00:1) forms cover
  // every spelling of an embedded IPv4 address, including the fully expanded
  // `0:0:0:0:0:ffff:7f00:1` that a literal prefix check would miss.
  ["::", 96],
  ["::ffff:0:0", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  ipv6Ranges.addSubnet(network, prefix, "ipv6");
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  const family = isIP(normalized);
  // Two lists on purpose: a BlockList holding ::ffff:0:0/96 also matches
  // plain IPv4 queries (Node treats every IPv4 address as its mapped form),
  // so IPv4 literals must never be checked against the IPv6 list.
  if (family === 4) return ipv4Ranges.check(normalized, "ipv4");
  if (family === 6) return ipv6Ranges.check(normalized, "ipv6");
  // Anything that is not a clean IP literal is treated as private.
  return true;
}

export type ResolvedTarget = {
  address: string;
  family: 4 | 6;
};

export async function assertAllowedUrl(url: URL, allowPrivate: boolean): Promise<ResolvedTarget | undefined> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are supported.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("Private and local hosts are blocked.");
    }
  }
  const direct = isIP(host);
  if (direct !== 0) {
    if (!allowPrivate && isPrivateAddress(host)) {
      throw new Error("Private network addresses are blocked.");
    }
    return { address: host, family: direct as 4 | 6 };
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
  if (!allowPrivate && addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error("Host resolves to a private network address.");
  }
  const first = addresses[0];
  return first ? { address: first.address, family: first.family as 4 | 6 } : undefined;
}

export type PinnedResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  url: string;
};

/**
 * Performs an HTTP(S) GET request pinned to the DNS resolution validated by
 * `assertAllowedUrl`, preventing DNS rebinding between validation and connect.
 */
export async function pinnedGet(
  url: URL,
  options: {
    allowPrivate: boolean;
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
  },
): Promise<PinnedResponse> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 4;

  let current = url;
  for (let hop = 0; hop < maxRedirects; hop++) {
    const resolved = await assertAllowedUrl(current, options.allowPrivate);
    const res = await singlePinnedRequest(current, resolved, {
      headers: options.headers,
      timeoutMs,
      maxBytes,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.location;
      const location = Array.isArray(loc) ? loc[0] : loc;
      if (!location) return res;
      current = new URL(location, current);
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects.");
}

function singlePinnedRequest(
  url: URL,
  resolved: ResolvedTarget | undefined,
  options: {
    headers?: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
  },
): Promise<PinnedResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method: "GET",
        headers: options.headers,
        timeout: options.timeoutMs,
        ...(resolved
          ? {
              lookup: (_hostname, lookupOptions, cb) => {
                if (lookupOptions.all) {
                  cb(null, [{ address: resolved.address, family: resolved.family }]);
                } else {
                  cb(null, resolved.address, resolved.family);
                }
              },
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > options.maxBytes) {
            req.destroy();
            rejectPromise(new Error(`Response is larger than ${options.maxBytes} bytes.`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            url: url.toString(),
          });
        });
        res.on("error", rejectPromise);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs} ms.`));
    });
    req.on("error", rejectPromise);
    req.end();
  });
}
