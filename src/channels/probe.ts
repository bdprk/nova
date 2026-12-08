import { get as httpRequest } from "node:http";
import { get as httpsRequest } from "node:https";
import type { ChannelProbeResult } from "./types.ts";
import { errorMessage } from "./util.ts";

const PROBE_TIMEOUT_MS = 10_000;

type ProbeResponse = {
  ok: boolean;
  status: number;
  body: unknown;
  error?: string;
};

/**
 * One authenticated request with a hard timeout. Probes must never throw: a
 * credential check runs while the user is editing a form, and a network hiccup
 * has to render as "not connected" rather than an unhandled rejection.
 */
export async function probeRequest(url: string, init: RequestInit = {}): Promise<ProbeResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: undefined, error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Same contract as `probeRequest`, but goes through node's http stack so a
 * proxy agent can be supplied (Telegram is the one channel with a proxy field,
 * and undici's fetch does not accept a node http agent).
 */
export function probeRequestViaAgent(
  url: string,
  agent: import("node:http").Agent | undefined,
): Promise<ProbeResponse> {
  return new Promise((resolve) => {
    const isHttps = url.startsWith("https:");
    const send = isHttps ? httpsRequest : httpRequest;
    const request = send(url, agent ? ({ agent } as never) : {}, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = text;
        }
        const status = response.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, body });
      });
      response.on("error", (error) => resolve({ ok: false, status: 0, body: undefined, error: errorMessage(error) }));
    });
    request.setTimeout(PROBE_TIMEOUT_MS, () => request.destroy(new Error("Probe timed out")));
    request.on("error", (error) => resolve({ ok: false, status: 0, body: undefined, error: errorMessage(error) }));
    request.end();
  });
}

/** Pulls a human-readable message out of the many error envelopes these APIs use. */
export function probeMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") {
    return typeof body === "string" && body.trim() ? body.trim().slice(0, 200) : undefined;
  }
  const record = body as Record<string, unknown>;
  for (const key of ["error_description", "description", "error", "message", "msg", "errmsg", "error_msg", "detail"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object") {
      const nested = (value as Record<string, unknown>).message;
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  }
  const base = record.base_resp;
  if (base && typeof base === "object") {
    const message = (base as Record<string, unknown>).errmsg;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return undefined;
}

export function probeFailure(response: ProbeResponse): ChannelProbeResult {
  const detail = probeMessage(response.body);
  if (response.error) return { ok: false, error: response.error };
  if (detail) return { ok: false, error: detail };
  return { ok: false, error: response.status ? `HTTP ${response.status}` : "request failed" };
}

/** Wraps a probe body so a thrown error still comes back as a result. */
export async function runProbe(fn: () => Promise<ChannelProbeResult>): Promise<ChannelProbeResult> {
  try {
    return await fn();
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
