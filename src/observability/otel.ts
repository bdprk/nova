import { randomBytes } from "node:crypto";

export type OtelSpanInput = {
  readonly name: string;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly status?: "ok" | "error";
  readonly attributes?: Record<string, string | number | boolean>;
};

export type OtelExporterOptions = {
  readonly endpoint?: string;
  readonly serviceName?: string;
  readonly timeoutMs?: number;
};

function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function toOtlpAttributes(attrs: Record<string, string | number | boolean> | undefined) {
  if (!attrs) return [];
  return Object.entries(attrs).map(([key, value]) => {
    if (typeof value === "boolean") return { key, value: { boolValue: value } };
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

/**
 * Optional, zero-dependency OTLP/HTTP JSON span exporter compatible with
 * local Phoenix / OpenTelemetry collectors. Disabled unless `endpoint` or
 * `NOVA_OTEL_ENDPOINT` is configured; export failures never throw into callers.
 */
export class OtelTracer {
  readonly endpoint: string | undefined;
  readonly serviceName: string;
  readonly timeoutMs: number;

  constructor(options: OtelExporterOptions = {}) {
    const raw = options.endpoint ?? process.env.NOVA_OTEL_ENDPOINT;
    this.endpoint = raw?.trim() ? raw.trim() : undefined;
    this.serviceName = options.serviceName ?? "nova";
    this.timeoutMs = options.timeoutMs ?? 2_000;
  }

  get enabled(): boolean {
    return this.endpoint !== undefined;
  }

  buildPayload(span: OtelSpanInput) {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.serviceName } }],
          },
          scopeSpans: [
            {
              scope: { name: "nova.observability" },
              spans: [
                {
                  traceId: span.traceId ?? hexId(16),
                  spanId: hexId(8),
                  parentSpanId: span.parentSpanId ?? "",
                  name: span.name,
                  kind: 1,
                  startTimeUnixNano: String(Math.round(span.startTimeMs * 1_000_000)),
                  endTimeUnixNano: String(Math.round(span.endTimeMs * 1_000_000)),
                  attributes: toOtlpAttributes(span.attributes),
                  status: { code: span.status === "error" ? 2 : 1 },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  async emit(span: OtelSpanInput): Promise<boolean> {
    if (!this.endpoint) return false;
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.buildPayload(span)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
