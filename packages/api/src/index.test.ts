import { describe, expect, it } from "vitest";

import type { BundlerClient } from "./bundler-client.js";
import { EntryPointMonitor } from "./entrypoint-monitor.js";
import { createApp, validateConfig } from "./index.js";
import { StaticPriceProvider } from "./test-helpers.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import type { OnChainPaymasterPolicy, PaymasterPolicySource } from "./paymaster-policy.js";
import {
  type JsonRpcRequest,
  type JsonRpcResponse,
  SERVO_GAS_LIMIT_DEFAULTS,
} from "@agent-paymaster/shared";

const ENTRY_POINT_V07 = "0x0000000071727de22e5e9d8baf0edac6f37da032";
const TEST_QUOTE_SIGNER_PRIVATE_KEY = `0x${"2".repeat(64)}` as const;
const TEST_PAYMASTER_ADDRESS = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_TOKEN_ADDRESS = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TEST_FACTORY_ADDRESS = "0xcccccccccccccccccccccccccccccccccccccccc";

const SAMPLE_USER_OPERATION = {
  sender: "0x1111111111111111111111111111111111111111",
  nonce: "0x1",
  initCode: "0x",
  callData: "0x1234",
  maxFeePerGas: "0x100",
  maxPriorityFeePerGas: "0x10",
  signature: "0x99",
};

const FUNDED_SENDER = {
  getTokenState: async () => ({ balance: 10n ** 18n, allowance: 10n ** 18n }),
};

class FakeBundlerClient implements BundlerClient {
  readonly rpcCalls: JsonRpcRequest[] = [];
  healthChecks = 0;

  async rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    this.rpcCalls.push(request);

    if (request.method === "eth_estimateUserOperationGas") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          callGasLimit: "0xd6f8",
          verificationGasLimit: "0x1d4c8",
          preVerificationGas: "0x5274",
          paymasterVerificationGasLimit: "0x1d4c0",
          paymasterPostOpGasLimit: "0x13880",
        },
      };
    }

    if (request.method === "eth_supportedEntryPoints") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: [ENTRY_POINT_V07],
      };
    }

    return {
      jsonrpc: "2.0",
      id: request.id,
      result: { ok: true },
    };
  }

  async health() {
    this.healthChecks += 1;

    return {
      status: "ok" as const,
      latencyMs: 2,
      details: {
        service: "bundler",
        pendingUserOperations: 1,
        submittingUserOperations: 0,
        mempoolDepth: {
          pending: 1,
          submitting: 0,
          total: 1,
        },
        mempoolAgeMs: {
          pendingOldest: 2300,
          submittingOldest: 0,
        },
        mempoolAgeDistribution: {
          pending: {
            le_30000ms: 1,
            le_60000ms: 0,
            le_300000ms: 0,
            le_900000ms: 0,
            gt_900000ms: 0,
          },
          submitting: {
            le_30000ms: 0,
            le_60000ms: 0,
            le_300000ms: 0,
            le_900000ms: 0,
            gt_900000ms: 0,
          },
        },
        submitter: {
          lastKnownBalanceWei: "123000000000000000",
        },
        operationalMetrics: {
          userOpsAcceptedTotal: 2,
          userOpsIncludedTotal: 1,
          userOpsFailedTotal: 1,
          acceptanceToInclusionSuccessRate: 0.5,
          averageAcceptanceToInclusionMs: 1800,
          simulationFailureReasons: {
            simulation_failed: 1,
          },
          revertReasons: {
            AA23_reverted: 1,
          },
          unpaidInclusionsTotal: 2,
          unpaidGasCostWeiTotal: "4000000000000000",
        },
        circuitBreaker: {
          open: true,
          openUntil: "2026-12-01T12:00:00.000Z",
          recentUnpaidOperations: 1,
          recentUnpaidGasCostWei: "1000",
        },
      },
    };
  }
}

class MissingPaymasterGasBundlerClient extends FakeBundlerClient {
  async rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    this.rpcCalls.push(request);

    if (request.method === "eth_estimateUserOperationGas") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          callGasLimit: "0x88d8",
          verificationGasLimit: "0x1d4c8",
          preVerificationGas: "0x5274",
        },
      };
    }

    return super.rpc(request);
  }
}

class RejectAmbiguousInitCodeBundlerClient extends FakeBundlerClient {
  async rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    this.rpcCalls.push(request);

    if (request.method === "eth_estimateUserOperationGas") {
      const [userOp] = request.params as [Record<string, unknown>, string];
      const hasInitCode = userOp.initCode !== undefined && userOp.initCode !== null;
      const hasFactory = userOp.factory !== undefined && userOp.factory !== null;

      if (hasInitCode && hasFactory) {
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32602,
            message: "Provide either initCode or factory/factoryData, not both",
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          callGasLimit: "0xd6f8",
          verificationGasLimit: "0x1d4c8",
          preVerificationGas: "0x5274",
          paymasterVerificationGasLimit: "0x1d4c0",
          paymasterPostOpGasLimit: "0x13880",
        },
      };
    }

    if (request.method === "eth_supportedEntryPoints") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: [ENTRY_POINT_V07],
      };
    }

    return {
      jsonrpc: "2.0",
      id: request.id,
      result: { ok: true },
    };
  }
}

const createTestApp = (
  bundlerClient: BundlerClient,
  options: {
    rateLimiter?: FixedWindowRateLimiter;
    policySource?: PaymasterPolicySource | null;
  } = {},
) =>
  createApp({
    bundlerClient,
    rateLimiter: options.rateLimiter,
    entryPointMonitor: null,
    config: {
      paymaster: {
        priceProvider: new StaticPriceProvider(3_000_000_000n),
        quoteSignerPrivateKey: TEST_QUOTE_SIGNER_PRIVATE_KEY,
        policySource: options.policySource ?? null,
        paymasterAddress: TEST_PAYMASTER_ADDRESS,
        accountFactoryAddress: TEST_FACTORY_ADDRESS,
        gasPriceOracle: {
          getGasPriceGuidance: async () => ({
            baseFeePerGas: "0x80" as const,
            suggestedMaxFeePerGas: "0x100" as const,
            suggestedMaxPriorityFeePerGas: "0x10" as const,
            fetchedAt: new Date(0).toISOString(),
          }),
        },
        tokenStateReader: FUNDED_SENDER,
        tokenAddresses: {
          taikoMainnet: TEST_TOKEN_ADDRESS,
          taikoHoodi: TEST_TOKEN_ADDRESS,
        },
      },
    },
  });

describe("api gateway", () => {
  it("returns aggregated health", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/health");
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.service).toBe("api");
    expect(payload.status).toBe("ok");
    expect(payload.dependencies.bundler.status).toBe("ok");
    expect(bundlerClient.healthChecks).toBe(1);
  });

  it("proxies eth_* methods to bundler via /rpc", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_supportedEntryPoints",
        params: [],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result).toEqual([ENTRY_POINT_V07]);
    expect(bundlerClient.rpcCalls).toHaveLength(1);
    expect(bundlerClient.rpcCalls[0]?.method).toBe("eth_supportedEntryPoints");
  });

  it("serves pm_supportedEntryPoints from paymaster service", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "pm_supportedEntryPoints",
        params: [],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result).toEqual([ENTRY_POINT_V07]);
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("serves pm_getCapabilities from paymaster service", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "pm_getCapabilities",
        params: [],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.supportedEntryPoints).toEqual([ENTRY_POINT_V07]);
    expect(payload.result.accountFactoryAddress).toBe(TEST_FACTORY_ADDRESS);
    expect(payload.result.allowance).toEqual({
      standard: "EIP-2612",
      spender: "paymaster",
      bootstrap: "bundled-userop",
    });
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("serves pm_* methods from paymaster service via /rpc", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.paymaster).toMatch(/^0x[a-f0-9]{40}$/);
    expect(payload.result.token).toBe("USDC");
    expect(payload.result.maxTokenCost).toMatch(/^\d+\.\d{6}$/);

    const estimateCall = bundlerClient.rpcCalls.find(
      (call) => call.method === "eth_estimateUserOperationGas",
    );
    expect(estimateCall).toBeDefined();
  });

  it("rejects unsupported paymaster entryPoint before bundler estimation", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "pm_getPaymasterData",
        params: [
          SAMPLE_USER_OPERATION,
          "0xDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaD",
          "taikoMainnet",
        ],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toBe("Unsupported entryPoint");
    expect(payload.error.data?.reason).toBe("entrypoint_unsupported");
    expect(payload.error.data?.supportedEntryPoints).toEqual([ENTRY_POINT_V07]);
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("rejects eth_sendUserOperation with unsupported entryPoint before forwarding", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "eth_sendUserOperation",
        params: [SAMPLE_USER_OPERATION, "0xDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaDDeaD"],
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toBe("Unsupported entryPoint");
    expect(payload.error.data?.reason).toBe("entrypoint_unsupported");
    expect(payload.error.data?.supportedEntryPoints).toEqual([ENTRY_POINT_V07]);
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("exports metrics in Prometheus format", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    await app.request("/health");
    await app.request("/status");

    const response = await app.request("/metrics");
    expect(response.status).toBe(200);

    const body = await response.text();
    expect(body).toContain("api_http_requests_total");
    expect(body).toContain("api_http_request_duration_ms_count");
    expect(body).toContain('api_bundler_mempool_depth{state="pending"} 1');
    expect(body).toContain("api_userop_acceptance_to_inclusion_success_ratio 0.5");
    expect(body).toContain("api_quote_to_submission_conversion_ratio 0");
    expect(body).toContain('api_userop_simulation_failures_total{reason="simulation_failed"} 1');
    expect(body).toContain('api_userop_revert_reasons_total{reason="AA23_reverted"} 1');
    expect(body).toContain("api_bundler_unpaid_inclusions_total 2");
    expect(body).toContain("api_bundler_unpaid_gas_cost_wei_total 4000000000000000");
    expect(body).toContain("api_bundler_circuit_breaker_open 1");
    expect(body).toContain("api_bundler_circuit_breaker_recent_unpaid_operations 1");
  });

  it("serves OpenAPI description", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/openapi.json");
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.openapi).toBe("3.1.0");
    expect(payload.paths["/rpc"]).toBeDefined();
  });

  it("serves REST capabilities endpoint", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/capabilities");
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.supportedEntryPoints).toEqual([ENTRY_POINT_V07]);
    expect(payload.supportedTokens).toEqual([
      {
        symbol: "USDC",
        addresses: {
          taikoMainnet: TEST_TOKEN_ADDRESS,
          taikoHoodi: TEST_TOKEN_ADDRESS,
        },
      },
    ]);
    expect(payload.accountFactoryAddress).toBe(TEST_FACTORY_ADDRESS);
  });

  it("returns HTTP 200 for JSON-RPC errors", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient, {
      rateLimiter: new FixedWindowRateLimiter({
        maxRequestsPerWindow: 1,
        windowMs: 120_000,
      }),
    });

    const parseError = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: "{",
    });
    expect(parseError.status).toBe(200);

    const invalidRequest = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ foo: "bar" }),
    });
    expect(invalidRequest.status).toBe(200);

    const first = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "1.2.3.4",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_supportedEntryPoints",
        params: [{ sender: "0xnotanaddress" }],
      }),
    });
    expect(first.status).toBe(200);

    const second = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "1.2.3.4",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "eth_supportedEntryPoints",
        params: [{ sender: "0xstillnotanaddress" }],
      }),
    });
    expect(second.status).toBe(200);
    const payload = await second.json();
    expect(payload.error.code).toBe(-32005);
  });

  it("does not expose pricing internals from /status", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/status");
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.paymaster.usdcPerEth).toBeUndefined();
    expect(payload.paymaster.tokenAddresses).toBeUndefined();
    expect(payload.paymaster.surchargeBps).toBeUndefined();
  });

  it("accepts config with a single valid chain token address", () => {
    expect(() =>
      validateConfig({
        PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY: TEST_QUOTE_SIGNER_PRIVATE_KEY,
        PAYMASTER_ADDRESS: TEST_PAYMASTER_ADDRESS,
        USDC_MAINNET_ADDRESS: TEST_TOKEN_ADDRESS,
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it("accepts oracle mode when an Ethereum mainnet RPC is configured", () => {
    expect(() =>
      validateConfig({
        PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY: TEST_QUOTE_SIGNER_PRIVATE_KEY,
        PAYMASTER_ADDRESS: TEST_PAYMASTER_ADDRESS,
        ETHEREUM_MAINNET_RPC_URL: "https://ethereum-rpc.example",
        USDC_MAINNET_ADDRESS: TEST_TOKEN_ADDRESS,
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it("rejects config with no chain token addresses", () => {
    expect(() =>
      validateConfig({
        PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY: TEST_QUOTE_SIGNER_PRIVATE_KEY,
        PAYMASTER_ADDRESS: TEST_PAYMASTER_ADDRESS,
      } as NodeJS.ProcessEnv),
    ).toThrow("At least one USDC_*_ADDRESS must be configured");
  });

  it("rejects deprecated static pricing configuration", () => {
    expect(() =>
      validateConfig({
        PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY: TEST_QUOTE_SIGNER_PRIVATE_KEY,
        PAYMASTER_ADDRESS: TEST_PAYMASTER_ADDRESS,
        PAYMASTER_STATIC_USDC_PER_ETH_MICROS: "3000000000",
        USDC_MAINNET_ADDRESS: TEST_TOKEN_ADDRESS,
      } as NodeJS.ProcessEnv),
    ).toThrow("PAYMASTER_STATIC_USDC_PER_ETH_MICROS is no longer supported");
  });

  it("pm_getPaymasterData returns an ERC-20 mode Pimlico paymasterData blob", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.result.paymasterData).toBeDefined();

    // 118-byte inner config + 65-byte signature = 183 bytes = 366 hex chars + "0x" prefix.
    const paymasterData: string = payload.result.paymasterData;
    expect(paymasterData.length).toBe(2 + (118 + 65) * 2);

    // First byte of paymasterData = mode byte = (1 << 1) | 0 = 0x02 (ERC20, bundler allowlist enforced).
    expect(paymasterData.slice(2, 4)).toBe("02");
  });

  it("pm_getPaymasterData signs lower billed inner gas than the outer execution caps", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();

    expect(payload.result.paymasterPostOpGasLimit).toBe("0x13880");
    expect(payload.result.paymasterVerificationGasLimit).toBe("0x1d4c0");

    const paymasterData: string = payload.result.paymasterData;
    const configHex = paymasterData.slice(2);
    // Bytes 34..50 within the inner config = billed postOpGas.
    expect(configHex.slice(68, 100)).toBe("0000000000000000000000000000c350");
    // Bytes 82..98 within the inner config = billed paymasterValidationGasLimit.
    expect(configHex.slice(164, 196)).toBe("0000000000000000000000000000c350");
  });

  it("pm_getPaymasterStubData ignores extra context params", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "pm_getPaymasterStubData",
        params: [
          SAMPLE_USER_OPERATION,
          ENTRY_POINT_V07,
          "taikoMainnet",
          {
            permit: {
              value: "999999999",
              deadline: "1900000000",
              signature: "0xaabbccdd",
            },
          },
        ],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.isStub).toBe(true);
    expect(payload.result.paymasterData).toBeDefined();
  });

  it("pm_getPaymasterStubData succeeds with minimal UserOp (no initCode/signature)", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const minimalUserOp = {
      sender: "0x1111111111111111111111111111111111111111",
      nonce: "0x1",
      callData: "0x1234",
      maxFeePerGas: "0x100",
      maxPriorityFeePerGas: "0x10",
    };

    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "pm_getPaymasterStubData",
        params: [minimalUserOp, ENTRY_POINT_V07, "taikoMainnet", {}],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.isStub).toBe(true);
    expect(payload.result.paymasterData).toBeDefined();

    // Verify the bundler received defaults for missing fields
    const estimateCall = bundlerClient.rpcCalls.find(
      (call) => call.method === "eth_estimateUserOperationGas",
    );
    expect(estimateCall).toBeDefined();
    const sentUserOp = (estimateCall!.params as unknown[])[0] as Record<string, unknown>;
    expect(sentUserOp.initCode).toBe("0x");
    expect(sentUserOp.signature).toBeDefined();
    expect(sentUserOp.signature).not.toBe("0x");
  });

  it("pm_getPaymasterStubData accepts v0.7 factory/factoryData deployment fields", async () => {
    const bundlerClient = new RejectAmbiguousInitCodeBundlerClient();
    const app = createTestApp(bundlerClient);
    const factoryData = "0xabcdef";
    const v07UserOp = {
      sender: SAMPLE_USER_OPERATION.sender,
      nonce: SAMPLE_USER_OPERATION.nonce,
      factory: TEST_FACTORY_ADDRESS,
      factoryData,
      callData: SAMPLE_USER_OPERATION.callData,
      maxFeePerGas: SAMPLE_USER_OPERATION.maxFeePerGas,
      maxPriorityFeePerGas: SAMPLE_USER_OPERATION.maxPriorityFeePerGas,
    };

    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "pm_getPaymasterStubData",
        params: [v07UserOp, ENTRY_POINT_V07, "taikoMainnet", {}],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.isStub).toBe(true);

    const estimateCall = bundlerClient.rpcCalls.find(
      (call) => call.method === "eth_estimateUserOperationGas",
    );
    const sentUserOp = (estimateCall!.params as unknown[])[0] as Record<string, unknown>;
    expect(sentUserOp.initCode).toBe(`${TEST_FACTORY_ADDRESS}${factoryData.slice(2)}`);
    expect(sentUserOp.factory).toBeUndefined();
    expect(sentUserOp.factoryData).toBeUndefined();
    expect(sentUserOp.signature).toBeDefined();
    expect(sentUserOp.signature).not.toBe("0x");
  });

  it("pm_getPaymasterStubData rejects invalid v0.7 factory length before estimation", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 23,
        method: "pm_getPaymasterStubData",
        params: [
          {
            sender: SAMPLE_USER_OPERATION.sender,
            nonce: SAMPLE_USER_OPERATION.nonce,
            factory: "0x1234",
            factoryData: "0xabcdef",
            callData: SAMPLE_USER_OPERATION.callData,
            maxFeePerGas: SAMPLE_USER_OPERATION.maxFeePerGas,
            maxPriorityFeePerGas: SAMPLE_USER_OPERATION.maxPriorityFeePerGas,
          },
          ENTRY_POINT_V07,
          "taikoMainnet",
          {},
        ],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain("userOperation.factory must be a 20-byte address");
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("pm_getPaymasterStubData preserves caller-provided initCode and signature", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "pm_getPaymasterStubData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "taikoMainnet", {}],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.isStub).toBe(true);

    // Verify the bundler received the caller's original values
    const estimateCall = bundlerClient.rpcCalls.find(
      (call) => call.method === "eth_estimateUserOperationGas",
    );
    const sentUserOp = (estimateCall!.params as unknown[])[0] as Record<string, unknown>;
    expect(sentUserOp.initCode).toBe("0x");
    expect(sentUserOp.signature).toBe("0x99");
  });

  it("health includes entrypoint deposit when monitor is provided", async () => {
    const bundlerClient = new FakeBundlerClient();
    const balanceHex = "0x" + 10_000_000_000_000_000n.toString(16).padStart(64, "0");
    const monitor = new EntryPointMonitor({
      paymasterAddress: TEST_PAYMASTER_ADDRESS,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: "ep-deposit", result: balanceHex }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const app = createApp({
      bundlerClient,
      entryPointMonitor: monitor,
      config: {
        paymaster: {
          priceProvider: new StaticPriceProvider(3_000_000_000n),
          quoteSignerPrivateKey: TEST_QUOTE_SIGNER_PRIVATE_KEY,
          policySource: null,
          paymasterAddress: TEST_PAYMASTER_ADDRESS,
          tokenAddresses: { taikoMainnet: TEST_TOKEN_ADDRESS },
        },
      },
    });

    const response = await app.request("/health");
    const payload = await response.json();
    expect(payload.status).toBe("ok");
    expect(payload.dependencies.entryPointDeposit.status).toBe("ok");
    expect(payload.dependencies.entryPointDeposit.balanceWei).toBe("10000000000000000");
  });

  it("health degrades when entrypoint deposit is critical", async () => {
    const bundlerClient = new FakeBundlerClient();
    const balanceHex = "0x" + 100_000_000_000_000n.toString(16).padStart(64, "0");
    const monitor = new EntryPointMonitor({
      paymasterAddress: TEST_PAYMASTER_ADDRESS,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: "ep-deposit", result: balanceHex }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const app = createApp({
      bundlerClient,
      entryPointMonitor: monitor,
      config: {
        paymaster: {
          priceProvider: new StaticPriceProvider(3_000_000_000n),
          quoteSignerPrivateKey: TEST_QUOTE_SIGNER_PRIVATE_KEY,
          policySource: null,
          paymasterAddress: TEST_PAYMASTER_ADDRESS,
          tokenAddresses: { taikoMainnet: TEST_TOKEN_ADDRESS },
        },
      },
    });

    const response = await app.request("/health");
    const payload = await response.json();
    expect(payload.status).toBe("degraded");
    expect(payload.dependencies.entryPointDeposit.status).toBe("critical");
  });

  it("health stays ok when entrypoint deposit is low but not critical", async () => {
    const bundlerClient = new FakeBundlerClient();
    const balanceHex = "0x" + 1_000_000_000_000_000n.toString(16).padStart(64, "0");
    const monitor = new EntryPointMonitor({
      paymasterAddress: TEST_PAYMASTER_ADDRESS,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: "ep-deposit", result: balanceHex }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const app = createApp({
      bundlerClient,
      entryPointMonitor: monitor,
      config: {
        paymaster: {
          priceProvider: new StaticPriceProvider(3_000_000_000n),
          quoteSignerPrivateKey: TEST_QUOTE_SIGNER_PRIVATE_KEY,
          policySource: null,
          paymasterAddress: TEST_PAYMASTER_ADDRESS,
          tokenAddresses: { taikoMainnet: TEST_TOKEN_ADDRESS },
        },
      },
    });

    const response = await app.request("/health");
    const payload = await response.json();
    expect(payload.status).toBe("ok");
    expect(payload.dependencies.entryPointDeposit.status).toBe("low");
  });

  it("falls back to configured paymaster gas limits via pm_getPaymasterData", async () => {
    const bundlerClient = new MissingPaymasterGasBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result.paymasterVerificationGasLimit).toBe("0x249f0");
    expect(payload.result.paymasterPostOpGasLimit).toBe("0x13880");
  });

  it("resolves hex chain ID (0x28c58) in pm_getPaymasterData", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "0x28c58"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result).toBeDefined();
    expect(payload.result.token).toBe("USDC");
    expect(payload.result.paymasterAndData).toMatch(/^0x/);
  });

  it("resolves hex chain ID for taikoHoodi (0x28c65)", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "pm_getPaymasterData",
        params: [SAMPLE_USER_OPERATION, ENTRY_POINT_V07, "0x28c65"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result).toBeDefined();
    expect(payload.result.token).toBe("USDC");
  });

  it("returns validation errors with code -32602 and useful message", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    // Invalid sender address
    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "pm_getPaymasterData",
        params: [
          { ...SAMPLE_USER_OPERATION, sender: "not-an-address" },
          ENTRY_POINT_V07,
          "taikoMainnet",
        ],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.error).toBeDefined();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain("must be a valid");
  });

  it("returns -32602 for missing required fields instead of -32603", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    // Missing userOperation entirely
    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "pm_getPaymasterData",
        params: ["not-an-object", ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.error).toBeDefined();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain("is required");
  });

  it("returns -32602 for hex quantity validation errors", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "pm_getPaymasterData",
        params: [{ ...SAMPLE_USER_OPERATION, nonce: "not-hex" }, ENTRY_POINT_V07, "taikoMainnet"],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.error).toBeDefined();
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain("must be a hex quantity");
  });

  it("returns eth_chainId as hex string", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    const response = await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 40,
        method: "eth_chainId",
        params: [],
      }),
    });

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.result).toBe("0x28c58");
    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });

  it("eth_chainId is not forwarded to bundler", async () => {
    const bundlerClient = new FakeBundlerClient();
    const app = createTestApp(bundlerClient);

    await app.request("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "eth_chainId",
        params: [],
      }),
    });

    expect(bundlerClient.rpcCalls).toHaveLength(0);
  });
});

describe("on-chain paymaster policy health", () => {
  interface HealthBody {
    status: string;
    dependencies: { paymasterPolicy: Record<string, unknown> };
  }
  const readJson = async <T>(response: Response | Promise<Response>): Promise<T> =>
    (await (await response).json()) as T;
  // StaticPriceProvider(3_000_000_000n) + 5% surcharge signs 3_150_000_000.
  const policySource = (minExchangeRate: bigint): PaymasterPolicySource => ({
    getPolicy: async (): Promise<OnChainPaymasterPolicy> => ({
      limits: {
        maxFeePerGas: 1_000_000_000n,
        ...SERVO_GAS_LIMIT_DEFAULTS,
      },
      settlementToken: TEST_TOKEN_ADDRESS,
      minExchangeRate,
    }),
  });

  it("reports policy headroom and stays ok when it is ample", async () => {
    const app = createTestApp(new FakeBundlerClient(), {
      policySource: policySource(1_000_000_000n),
    });

    const payload = await readJson<HealthBody>(app.request("/health"));
    expect(payload.status).toBe("ok");
    expect(payload.dependencies.paymasterPolicy).toMatchObject({
      status: "ok",
      exchangeRate: "3150000000",
      minExchangeRate: "1000000000",
      headroomBps: 21_500,
    });
  });

  it("degrades /health and /status when headroom over minExchangeRate is low", async () => {
    const app = createTestApp(new FakeBundlerClient(), {
      policySource: policySource(3_000_000_000n),
    });

    const health = await readJson<HealthBody>(app.request("/health"));
    expect(health.status).toBe("degraded");
    expect(health.dependencies.paymasterPolicy).toMatchObject({
      status: "low_headroom",
      headroomBps: 500,
    });

    const status = await readJson<HealthBody>(app.request("/status"));
    expect(status.status).toBe("degraded");
    expect(status.dependencies.paymasterPolicy.status).toBe("low_headroom");
  });

  it("degrades /health when the policy cannot be read", async () => {
    const app = createTestApp(new FakeBundlerClient(), {
      policySource: {
        getPolicy: async () => {
          throw new Error("rpc down");
        },
      },
    });

    const payload = await readJson<HealthBody>(app.request("/health"));
    expect(payload.status).toBe("degraded");
    expect(payload.dependencies.paymasterPolicy).toMatchObject({
      status: "unavailable",
      error: "rpc down",
    });
  });

  it("exports headroom and policy status in /metrics", async () => {
    const app = createTestApp(new FakeBundlerClient(), {
      policySource: policySource(3_000_000_000n),
    });

    const body = await (await app.request("/metrics")).text();
    expect(body).toContain("api_paymaster_exchange_rate_headroom_bps 500");
    expect(body).toContain('api_paymaster_policy_status{status="low_headroom"} 1');
  });

  it("returns the policy refusal reason over /rpc", async () => {
    const app = createTestApp(new FakeBundlerClient(), {
      policySource: policySource(10_000_000_000n),
    });

    const response = await app.request("/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "pm_getPaymasterData",
        params: [
          {
            sender: "0x1111111111111111111111111111111111111111",
            nonce: "0x1",
            initCode: "0x",
            callData: "0x",
            maxFeePerGas: "0x100",
            maxPriorityFeePerGas: "0x10",
            signature: "0x",
          },
          ENTRY_POINT_V07,
          "taikoMainnet",
        ],
      }),
    });

    const payload = await readJson<{ error: { data: unknown } }>(response);
    expect(payload.error.data).toMatchObject({ reason: "exchange_rate_below_minimum" });
  });
});
