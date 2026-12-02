import type { JsonRpcRequest, JsonRpcResponse } from "@agent-paymaster/shared";
import { describe, expect, it } from "vitest";

import type { BundlerClient } from "./bundler-client.js";
import { createApp, type CreateAppOptions } from "./index.js";
import { MetricsRegistry } from "./metrics.js";
import { StaticPriceProvider } from "./test-helpers.js";

class EchoBundlerClient implements BundlerClient {
  async rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    return { jsonrpc: "2.0", id: request.id, result: [] };
  }

  async health() {
    return { status: "ok" as const, latencyMs: 0 };
  }
}

const createGateway = (config: CreateAppOptions["config"] = {}) => {
  const metrics = new MetricsRegistry();
  const app = createApp({
    bundlerClient: new EchoBundlerClient(),
    entryPointMonitor: null,
    metrics,
    config: {
      ...config,
      rateLimit: {
        windowMs: 60_000,
        maxRequestsPerWindow: 2,
        senderMaxRequestsPerWindow: 100,
        globalMaxRequestsPerWindow: 1_000,
        expensiveMethodMaxRequestsPerWindow: 100,
      },
      paymaster: {
        priceProvider: new StaticPriceProvider(3_000_000_000n),
        quoteSignerPrivateKey: `0x${"2".repeat(64)}`,
        policySource: null,
        paymasterAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        tokenAddresses: { taikoMainnet: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
        gasPriceOracle: { getGasPriceGuidance: async () => null },
      },
    },
  });
  return { app, metrics };
};

const call = (
  app: ReturnType<typeof createApp>,
  headers: Record<string, string>,
  method = "eth_supportedEntryPoints",
  params: unknown[] = [],
) =>
  app.request("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const isRateLimited = async (response: Response): Promise<boolean> =>
  ((await response.json()) as { error?: { code: number } }).error?.code === -32005;

describe("gateway client identification", () => {
  it("ignores client-controlled leftmost X-Forwarded-For entries", async () => {
    const { app } = createGateway();
    const results: boolean[] = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(
        await isRateLimited(await call(app, { "x-forwarded-for": `10.0.0.${index}, 203.0.113.7` })),
      );
    }

    expect(results).toEqual([false, false, true]);
  });

  it("does not trust cf-connecting-ip unless configured", async () => {
    const { app } = createGateway();
    const results: boolean[] = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(
        await isRateLimited(
          await call(app, {
            "x-forwarded-for": "203.0.113.7",
            "cf-connecting-ip": `10.0.0.${index}`,
          }),
        ),
      );
    }

    expect(results).toEqual([false, false, true]);
  });

  it("uses cf-connecting-ip when the deployment sits behind Cloudflare", async () => {
    const { app } = createGateway({
      clientIp: { trustedProxyHops: 1, trustCloudflareHeader: true },
    });
    const results: boolean[] = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(
        await isRateLimited(await call(app, { "cf-connecting-ip": `198.51.100.${index}` })),
      );
    }

    expect(results).toEqual([false, false, false]);
  });

  it("selects the entry appended by the outermost trusted proxy", async () => {
    const { app } = createGateway({
      clientIp: { trustedProxyHops: 2, trustCloudflareHeader: false },
    });
    const results: boolean[] = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(
        await isRateLimited(
          await call(app, { "x-forwarded-for": `10.0.0.${index}, 203.0.113.7, 10.10.0.1` }),
        ),
      );
    }

    expect(results).toEqual([false, false, true]);
  });
});

describe("gateway request limits", () => {
  it("rejects oversized /rpc bodies before parsing", async () => {
    const { app } = createGateway({ rpcMaxBodyBytes: 1_024 });
    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x".repeat(4_096), params: [] }),
    });

    expect(response.status).toBe(413);
  });

  it("rejects oversized /rpc bodies announced via Content-Length", async () => {
    const { app } = createGateway({ rpcMaxBodyBytes: 1_024 });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x".repeat(4_096), params: [] });
    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },
      body,
    });

    expect(response.status).toBe(413);
  });
});

describe("gateway metrics cardinality", () => {
  it("collapses unknown JSON-RPC methods into a single label", async () => {
    const { app, metrics } = createGateway();
    for (let index = 0; index < 25; index += 1) {
      await call(app, { "x-forwarded-for": `198.51.100.${index}` }, `attacker_method_${index}`);
    }

    const rendered = metrics.renderPrometheus();
    expect(rendered).not.toContain("attacker_method_");
    expect(rendered).toContain('method="<unknown>"');
  });

  it("does not label sender churn by client IP", async () => {
    const { app, metrics } = createGateway();
    for (let index = 0; index < 5; index += 1) {
      await call(app, { "x-forwarded-for": `198.51.100.${index}` }, "eth_supportedEntryPoints", [
        { sender: `0x${String(index).repeat(40)}` },
      ]);
    }

    const churnLines = metrics
      .renderPrometheus()
      .split("\n")
      .filter((line) => line.startsWith("api_sender_churn_per_ip"));
    expect(churnLines.length).toBeGreaterThan(0);
    expect(churnLines.join("\n")).not.toContain("ip=");
  });

  it("escapes backslashes, quotes and newlines in label values", () => {
    const metrics = new MetricsRegistry();
    metrics.incrementCounter("api_jsonrpc_requests_total", {
      method: 'a\\b"c\nd 1\napi_injected_metric 1',
      result: "ok",
    });

    const sample = metrics
      .renderPrometheus()
      .split("\n")
      .filter((line) => line.startsWith("api_jsonrpc_requests_total{"));
    expect(sample).toEqual([
      'api_jsonrpc_requests_total{method="a\\\\b\\"c\\nd 1\\napi_injected_metric 1",result="ok"} 1',
    ]);
    expect(metrics.renderPrometheus()).not.toMatch(/^api_injected_metric/m);
  });
});
