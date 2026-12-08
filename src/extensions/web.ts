import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 30_000;
const USER_AGENT = "aedot/0.1 (personal agent)";

const privateRanges = new BlockList();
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
  privateRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  privateRanges.addSubnet(network, prefix, "ipv6");
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return privateRanges.check(address, "ipv4");
  if (family === 6) return privateRanges.check(address, "ipv6");
  return true;
}

async function assertAllowed(url: URL, allowPrivate: boolean): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are supported.");
  }
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Private and local hosts are blocked.");
  }
  const direct = isIP(host);
  if (direct !== 0) {
    if (isPrivateAddress(host)) throw new Error("Private network addresses are blocked.");
    return;
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error("Host resolves to a private network address.");
  }
}

async function fetchFollowing(url: URL, allowPrivate: boolean): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    await assertAllowed(current, allowPrivate);
    const response = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
      headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return response;
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new Error("Too many redirects.");
}

async function readLimited(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error(`Response is larger than ${MAX_BODY_BYTES} bytes.`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    mdash: "—",
    ndash: "–",
    hellip: "…",
    copy: "©",
    rsquo: "’",
    lsquo: "‘",
    ldquo: "“",
    rdquo: "”",
  };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match);
}

function htmlToText(html: string): string {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line, index, lines) => line.length > 0 || (index > 0 && index < lines.length - 1))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return title ? `${title}\n\n${text}` : text;
}

export function createWebExtension(allowPrivateFetch: boolean) {
  return defineExtension({
    name: "aedot-web",
    tools: [
      defineTool({
        name: "fetch_url",
        description:
          "Fetch a public http(s) page or API and return its readable text. Use it for documentation, articles, and JSON APIs. Private and local network addresses are blocked.",
        parameters: obj({
          url: str({ description: "Absolute http(s) URL.", minLength: 1 }),
          max_chars: opt(int({ minimum: 500, maximum: MAX_TEXT_CHARS , description: "Maximum characters to return (default 15000)."})),
        }),
        execute: async (args) => {
          let url: URL;
          try {
            url = new URL(args.url);
          } catch {
            return { isError: true, output: [{ type: "text", text: "Invalid URL." }] };
          }
          try {
            const response = await fetchFollowing(url, allowPrivateFetch);
            const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
            const bytes = await readLimited(response);
            const raw = bytes.toString("utf8");
            let text: string;
            if (contentType.includes("html") || raw.trimStart().startsWith("<")) {
              text = htmlToText(raw);
            } else {
              text = raw;
            }
            const max = args.max_chars ?? 15_000;
            const truncated = text.length > max;
            return {
              output: [
                {
                  type: "text",
                  text: `URL: ${response.url || url.toString()}\nStatus: ${response.status}\n\n${text.slice(0, max)}${truncated ? "\n\n... truncated" : ""}`,
                },
              ],
              details: { url: url.toString(), status: response.status, contentType, bytes: bytes.byteLength, truncated },
            };
          } catch (error) {
            return { isError: true, output: [{ type: "text", text: `Fetch failed: ${error instanceof Error ? error.message : String(error)}` }] };
          }
        },
      }),
    ],
  });
}