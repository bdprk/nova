import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { pinnedGet } from "../net/ssrf.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 30_000;
const USER_AGENT = "nova/0.1 (personal agent)";

/** A code point a page is allowed to ask for; anything else stays literal. */
function entityCodePoint(value: string, radix: number): string | undefined {
  const point = Number.parseInt(value, radix);
  if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
    return undefined;
  }
  return String.fromCodePoint(point);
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
    // A crafted page can carry `&#x7fffffff;`; an unguarded fromCodePoint
    // would throw and fail the whole fetch instead of decoding around it.
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => entityCodePoint(hex, 16) ?? match)
    .replace(/&#(\d+);/g, (match, decimal: string) => entityCodePoint(decimal, 10) ?? match)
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
    name: "nova-web",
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
            const response = await pinnedGet(url, {
              allowPrivate: allowPrivateFetch,
              headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
              timeoutMs: 20_000,
              maxBytes: MAX_BODY_BYTES,
              maxRedirects: 4,
            });
            const ctHeader = response.headers["content-type"];
            const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader)?.toLowerCase() ?? "";
            const bytes = response.body;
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