import { randomUUID } from "node:crypto";

import {
  buildHealth,
  logEvent,
  RPC_INTERNAL_ERROR,
  ADDRESS_PATTERN,
  PRIVATE_KEY_PATTERN,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_PARSE_ERROR,
  RPC_RATE_LIMITED,
  type JsonRpcFailure,
  type JsonRpcId,
  type JsonRpcResponse,
  isJsonRpcFailure,
  isJsonRpcRequest,
  isObject,
  makeJsonRpcError,
  parseBigIntWithFallback,
  parsePositiveIntegerWithFallback,
  SERVO_GAS_LIMIT_DEFAULTS,
} from "@agent-paymaster/shared";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { type BundlerClient, type DependencyHealth, HttpBundlerClient } from "./bundler-client.js";
import { EntryPointMonitor, type DepositHealth } from "./entrypoint-monitor.js";
import { escapePrometheusLabelValue, MetricsRegistry } from "./metrics.js";
import { openApiDocument } from "./openapi.js";
import { RpcGasPriceOracle } from "./gas-price-oracle.js";
import {
  CachedPaymasterPolicySource,
  DEFAULT_POLICY_REFRESH_INTERVAL_MS,
  RpcPaymasterPolicyReader,
} from "./paymaster-policy.js";
import {
  type PaymasterPolicyHealth,
  PaymasterRpcError,
  PaymasterService,
  type PaymasterServiceConfigInput,
} from "./paymaster-service.js";
import {
  ChainlinkOracleSource,
  CoinbaseOracleSource,
  CompositePriceProvider,
  KrakenOracleSource,
} from "./price-provider.js";
import {
  EXPENSIVE_METHODS,
  type FixedWindowRateLimiter,
  LayeredRateLimiter,
  type RateLimitResult,
  SenderChurnTracker,
} from "./rate-limit.js";
import { RpcTokenStateReader } from "./token-state.js";

const USER_OPERATION_SUBMISSION_METHODS = new Set(["eth_sendUserOperation"]);

/** JSON-RPC methods the gateway serves. Anything else is labelled "<unknown>" in metrics. */
const KNOWN_RPC_METHODS = new Set([
  "eth_chainId",
  "eth_supportedEntryPoints",
  "eth_estimateUserOperationGas",
  "eth_sendUserOperation",
  "eth_getUserOperationByHash",
  "eth_getUserOperationReceipt",
  "pm_supportedEntryPoints",
  "pm_getCapabilities",
  "pm_getPaymasterStubData",
  "pm_getPaymasterData",
]);

const rpcMethodLabel = (method: string): string =>
  KNOWN_RPC_METHODS.has(method) ? method : "<unknown>";

const DEFAULT_RPC_MAX_BODY_BYTES = 128 * 1024;
const MAX_CLIENT_ID_LENGTH = 64;

/**
 * Detects validation errors thrown by input parsing and quote validation.
 *
 * These are safe to surface to callers as -32602 (Invalid params) because
 * they describe what the caller did wrong, not internal implementation
 * details. Internal errors (bundler failures, price provider errors, etc.)
 * are intentionally excluded so they stay as -32603 (Internal error).
 */
const isValidationError = (error: Error): boolean => {
  const message = error.message;

  return (
    message.includes("must be a valid") ||
    message.includes("must be a hex") ||
    message.includes("must be a string") ||
    message.includes("must be an object") ||
    message.includes("20-byte address") ||
    message.includes("is required") ||
    message.includes("Only USDC is supported") ||
    message.includes("Unsupported chain") ||
    message.includes("Unsupported paymaster method") ||
    message.includes("exceeds uint128") ||
    message.includes("exceeds supported range") ||
    message.includes("Permit value") ||
    message.includes("must be a valid integer")
  );
};

interface RateLimitConfig {
  windowMs: number;
  maxRequestsPerWindow: number;
  /** Per-sender limit within a window. Defaults to half of maxRequestsPerWindow. */
  senderMaxRequestsPerWindow: number;
  /** Global backstop across all callers. */
  globalMaxRequestsPerWindow: number;
  /** Per-IP budget for expensive methods (pm_*, estimation). */
  expensiveMethodMaxRequestsPerWindow: number;
}

interface ClientIpConfig {
  /**
   * Number of reverse proxies in front of the API that append to X-Forwarded-For. The client IP is
   * the entry added by the outermost one, i.e. index `length - trustedProxyHops`. 0 ignores the header.
   */
  trustedProxyHops: number;
  /** Only enable when every request is guaranteed to arrive through Cloudflare. */
  trustCloudflareHeader: boolean;
}

interface ApiConfig {
  bundlerRpcUrl: string;
  clientIp: ClientIpConfig;
  rpcMaxBodyBytes: number;
  bundlerHealthUrl: string;
  requestTimeoutMs: number;
  rateLimit: RateLimitConfig;
  paymaster: PaymasterServiceConfigInput;
  taikoRpcUrl?: string;
  entryPointLowThresholdWei?: bigint;
  entryPointCriticalThresholdWei?: bigint;
  /** How often the API re-reads ServoPaymaster's on-chain policy. */
  policyRefreshIntervalMs: number;
}

export interface CreateAppOptions {
  config?: Partial<ApiConfig>;
  bundlerClient?: BundlerClient;
  paymasterService?: PaymasterService;
  metrics?: MetricsRegistry;
  rateLimiter?: FixedWindowRateLimiter | LayeredRateLimiter;
  senderChurnTracker?: SenderChurnTracker;
  /** Pass an EntryPointMonitor instance, or `null` to explicitly disable. */
  entryPointMonitor?: EntryPointMonitor | null;
}

const DEFAULT_BUNDLER_RPC_URL = "http://127.0.0.1:3001/rpc";
const DEFAULT_PRICE_CACHE_SECONDS = 15;
const DEFAULT_MAX_DEVIATION_BPS = 75;
const DEFAULT_ORACLE_HTTP_TIMEOUT_MS = 2_000;
const DEFAULT_CHAINLINK_ETH_MAX_AGE_SECONDS = 7_200;
const DEFAULT_CHAINLINK_USDC_MAX_AGE_SECONDS = 86_400;
const DEFAULT_ETHEREUM_MAINNET_RPC_URL = "https://ethereum-rpc.publicnode.com";

const parseOptionalAddress = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }

  return ADDRESS_PATTERN.test(value) ? value : undefined;
};

const resolveConfig = (environment: NodeJS.ProcessEnv = process.env): ApiConfig => {
  const bundlerRpcUrl = environment.BUNDLER_RPC_URL ?? DEFAULT_BUNDLER_RPC_URL;
  const ethereumMainnetRpcUrl =
    environment.ETHEREUM_MAINNET_RPC_URL?.trim() || DEFAULT_ETHEREUM_MAINNET_RPC_URL;
  const tokenAddresses: NonNullable<PaymasterServiceConfigInput["tokenAddresses"]> = {};

  const mainnetToken = parseOptionalAddress(environment.USDC_MAINNET_ADDRESS);
  if (mainnetToken !== undefined) {
    tokenAddresses.taikoMainnet = mainnetToken;
  }

  const hoodiToken = parseOptionalAddress(environment.USDC_HOODI_ADDRESS);
  if (hoodiToken !== undefined) {
    tokenAddresses.taikoHoodi = hoodiToken;
  }

  const priceProvider = new CompositePriceProvider({
    primary: new ChainlinkOracleSource({
      ethereumRpcUrl: ethereumMainnetRpcUrl,
      ethUsdFeed: parseOptionalAddress(environment.PAYMASTER_CHAINLINK_ETH_USD_FEED) as
        | `0x${string}`
        | undefined,
      usdcUsdFeed: parseOptionalAddress(environment.PAYMASTER_CHAINLINK_USDC_USD_FEED) as
        | `0x${string}`
        | undefined,
      ethUsdMaxAgeMs:
        parsePositiveIntegerWithFallback(
          environment.PAYMASTER_CHAINLINK_ETH_USD_MAX_AGE_SECONDS,
          DEFAULT_CHAINLINK_ETH_MAX_AGE_SECONDS,
        ) * 1000,
      usdcUsdMaxAgeMs:
        parsePositiveIntegerWithFallback(
          environment.PAYMASTER_CHAINLINK_USDC_USD_MAX_AGE_SECONDS,
          DEFAULT_CHAINLINK_USDC_MAX_AGE_SECONDS,
        ) * 1000,
    }),
    fallbacks: [
      new CoinbaseOracleSource({
        timeoutMs: parsePositiveIntegerWithFallback(
          environment.PAYMASTER_ORACLE_HTTP_TIMEOUT_MS,
          DEFAULT_ORACLE_HTTP_TIMEOUT_MS,
        ),
      }),
      new KrakenOracleSource({
        timeoutMs: parsePositiveIntegerWithFallback(
          environment.PAYMASTER_ORACLE_HTTP_TIMEOUT_MS,
          DEFAULT_ORACLE_HTTP_TIMEOUT_MS,
        ),
      }),
    ],
    cacheTtlMs:
      parsePositiveIntegerWithFallback(
        environment.PAYMASTER_PRICE_CACHE_SECONDS,
        DEFAULT_PRICE_CACHE_SECONDS,
      ) * 1000,
    maxPrimaryDeviationBps: parsePositiveIntegerWithFallback(
      environment.PAYMASTER_ORACLE_MAX_DEVIATION_BPS,
      DEFAULT_MAX_DEVIATION_BPS,
    ),
  });

  const taikoRpcUrl = environment.TAIKO_RPC_URL?.trim() || undefined;

  const lowThresholdRaw = environment.ENTRYPOINT_LOW_DEPOSIT_WEI?.trim();
  const criticalThresholdRaw = environment.ENTRYPOINT_CRITICAL_DEPOSIT_WEI?.trim();

  const trustedProxyHops = Number.parseInt(environment.TRUSTED_PROXY_HOPS ?? "1", 10);

  return {
    bundlerRpcUrl,
    clientIp: {
      trustedProxyHops:
        Number.isInteger(trustedProxyHops) && trustedProxyHops >= 0 ? trustedProxyHops : 1,
      trustCloudflareHeader: environment.TRUST_CF_CONNECTING_IP?.trim().toLowerCase() === "true",
    },
    rpcMaxBodyBytes: parsePositiveIntegerWithFallback(
      environment.RPC_MAX_BODY_BYTES,
      DEFAULT_RPC_MAX_BODY_BYTES,
    ),
    bundlerHealthUrl: environment.BUNDLER_HEALTH_URL ?? bundlerRpcUrl.replace(/\/rpc$/u, "/health"),
    requestTimeoutMs: parsePositiveIntegerWithFallback(environment.REQUEST_TIMEOUT_MS, 2_500),
    rateLimit: {
      windowMs: parsePositiveIntegerWithFallback(environment.RATE_LIMIT_WINDOW_MS, 60_000),
      maxRequestsPerWindow: parsePositiveIntegerWithFallback(
        environment.RATE_LIMIT_MAX_REQUESTS,
        60,
      ),
      senderMaxRequestsPerWindow: parsePositiveIntegerWithFallback(
        environment.RATE_LIMIT_SENDER_MAX_REQUESTS,
        30,
      ),
      globalMaxRequestsPerWindow: parsePositiveIntegerWithFallback(
        environment.RATE_LIMIT_GLOBAL_MAX_REQUESTS,
        600,
      ),
      expensiveMethodMaxRequestsPerWindow: parsePositiveIntegerWithFallback(
        environment.RATE_LIMIT_EXPENSIVE_METHOD_MAX_REQUESTS,
        20,
      ),
    },
    paymaster: {
      paymasterAddress: parseOptionalAddress(environment.PAYMASTER_ADDRESS),
      quoteTtlSeconds: parsePositiveIntegerWithFallback(
        environment.PAYMASTER_QUOTE_TTL_SECONDS,
        90,
      ),
      surchargeBps: parsePositiveIntegerWithFallback(environment.PAYMASTER_SURCHARGE_BPS, 500),
      quoteSignerPrivateKey: environment.PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY as
        | `0x${string}`
        | undefined,
      accountFactoryAddress: parseOptionalAddress(environment.SERVO_ACCOUNT_FACTORY_ADDRESS),
      tokenAddresses,
      priceProvider,
      maxFeePerGasWei: parseBigIntWithFallback(
        environment.PAYMASTER_MAX_FEE_PER_GAS_WEI,
        1_000_000_000n,
      ),
      maxFeeGuidanceMultiplier: parseBigIntWithFallback(
        environment.PAYMASTER_MAX_FEE_GUIDANCE_MULTIPLIER,
        10n,
      ),
      exchangeRateHeadroomAlertBps: parsePositiveIntegerWithFallback(
        environment.PAYMASTER_EXCHANGE_RATE_HEADROOM_ALERT_BPS,
        2_000,
      ),
      gasLimitCaps: {
        maxCallGasLimit: parseBigIntWithFallback(
          environment.PAYMASTER_MAX_CALL_GAS_LIMIT,
          SERVO_GAS_LIMIT_DEFAULTS.maxCallGasLimit,
        ),
        maxVerificationGasLimit: parseBigIntWithFallback(
          environment.PAYMASTER_MAX_VERIFICATION_GAS_LIMIT,
          SERVO_GAS_LIMIT_DEFAULTS.maxVerificationGasLimit,
        ),
        maxPreVerificationGas: parseBigIntWithFallback(
          environment.PAYMASTER_MAX_PRE_VERIFICATION_GAS,
          SERVO_GAS_LIMIT_DEFAULTS.maxPreVerificationGas,
        ),
      },
    },
    taikoRpcUrl,
    entryPointLowThresholdWei: lowThresholdRaw ? BigInt(lowThresholdRaw) : undefined,
    entryPointCriticalThresholdWei: criticalThresholdRaw ? BigInt(criticalThresholdRaw) : undefined,
    policyRefreshIntervalMs: parsePositiveIntegerWithFallback(
      environment.PAYMASTER_POLICY_REFRESH_MS,
      DEFAULT_POLICY_REFRESH_INTERVAL_MS,
    ),
  };
};

export const validateConfig = (environment: NodeJS.ProcessEnv = process.env): void => {
  const errors: string[] = [];
  const configuredTokenAddresses = [
    ["USDC_MAINNET_ADDRESS", environment.USDC_MAINNET_ADDRESS],
    ["USDC_HOODI_ADDRESS", environment.USDC_HOODI_ADDRESS],
  ];
  const configuredOracleAddresses = [
    ["PAYMASTER_CHAINLINK_ETH_USD_FEED", environment.PAYMASTER_CHAINLINK_ETH_USD_FEED],
    ["PAYMASTER_CHAINLINK_USDC_USD_FEED", environment.PAYMASTER_CHAINLINK_USDC_USD_FEED],
  ];

  if (environment.PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY === undefined) {
    errors.push("PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY is required");
  } else if (!PRIVATE_KEY_PATTERN.test(environment.PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY)) {
    errors.push("PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY must be a 32-byte hex private key");
  }

  if (environment.PAYMASTER_ADDRESS === undefined) {
    errors.push("PAYMASTER_ADDRESS is required");
  } else if (!ADDRESS_PATTERN.test(environment.PAYMASTER_ADDRESS)) {
    errors.push("PAYMASTER_ADDRESS must be a valid 20-byte hex address");
  }

  if (environment.PAYMASTER_STATIC_USDC_PER_ETH_MICROS !== undefined) {
    errors.push("PAYMASTER_STATIC_USDC_PER_ETH_MICROS is no longer supported");
  }

  if (
    environment.ETHEREUM_MAINNET_RPC_URL !== undefined &&
    environment.ETHEREUM_MAINNET_RPC_URL.trim() === ""
  ) {
    errors.push("ETHEREUM_MAINNET_RPC_URL must not be empty");
  }

  let validTokenAddressCount = 0;
  for (const [name, value] of configuredTokenAddresses) {
    if (value === undefined) {
      continue;
    }

    if (!ADDRESS_PATTERN.test(value)) {
      errors.push(`${name} must be a valid 20-byte hex address`);
      continue;
    }

    validTokenAddressCount += 1;
  }

  for (const [name, value] of configuredOracleAddresses) {
    if (value !== undefined && !ADDRESS_PATTERN.test(value)) {
      errors.push(`${name} must be a valid 20-byte hex address`);
    }
  }

  if (validTokenAddressCount === 0) {
    errors.push("At least one USDC_*_ADDRESS must be configured");
  }

  if (errors.length > 0) {
    for (const e of errors) {
      logEvent("error", "config.invalid", { detail: e });
    }
    throw new Error(`Missing required configuration:\n  - ${errors.join("\n  - ")}`);
  }
};

const remoteAddress = (c: Context): string | null => {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    // Not running on the Node adapter (e.g. app.request in tests).
    return null;
  }
};

/**
 * Resolves the rate-limit identity of a request. Leftmost X-Forwarded-For entries are written by the
 * client and are never trusted; only the hop appended by our own outermost proxy is.
 */
export const resolveClientIp = (c: Context, config: ClientIpConfig): string => {
  const pick = (): string | null => {
    if (config.trustCloudflareHeader) {
      const cloudflare = c.req.header("cf-connecting-ip")?.trim();
      if (cloudflare) {
        return cloudflare;
      }
    }

    if (config.trustedProxyHops > 0) {
      const forwarded = (c.req.header("x-forwarded-for") ?? "")
        .split(",")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
      const index = forwarded.length - config.trustedProxyHops;
      if (index >= 0) {
        return forwarded[index];
      }
    }

    return remoteAddress(c);
  };

  return (pick() ?? "anonymous").slice(0, MAX_CLIENT_ID_LENGTH);
};

const normalizeSender = (value: unknown): string | null =>
  typeof value === "string" && ADDRESS_PATTERN.test(value) ? value.toLowerCase() : null;

const senderFromRpcPayload = (payload: unknown): string | null => {
  if (!isJsonRpcRequest(payload) || !Array.isArray(payload.params) || payload.params.length === 0) {
    return null;
  }

  const firstParam = payload.params[0];
  if (!isObject(firstParam)) {
    return null;
  }

  return normalizeSender(firstParam.sender);
};

const applyRateLimitHeaders = (response: Response, result: RateLimitResult): void => {
  response.headers.set("X-RateLimit-Limit", String(result.limit));
  response.headers.set("X-RateLimit-Remaining", String(result.remaining));
  response.headers.set("X-RateLimit-Reset", String(result.resetAt));
};

const KNOWN_ROUTES = new Set([
  "/health",
  "/status",
  "/capabilities",
  "/metrics",
  "/openapi.json",
  "/rpc",
]);

const resolveRouteLabel = (path: string): string =>
  path === "/" ? "/" : KNOWN_ROUTES.has(path) ? path : "<unknown>";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  isObject(value) ? value : null;

const parseNonNegativeNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }

  return null;
};

const parseUnsignedIntegerString = (value: unknown): string | null => {
  if (typeof value === "string" && /^[0-9]+$/u.test(value)) {
    return value;
  }

  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }

  return null;
};

const parseNumericRecord = (value: unknown): Record<string, number> => {
  const source = asRecord(value);
  if (source === null) {
    return {};
  }

  const parsed: Record<string, number> = {};
  for (const [key, raw] of Object.entries(source)) {
    const numeric = parseNonNegativeNumber(raw);
    if (numeric !== null) {
      parsed[key] = numeric;
    }
  }

  return parsed;
};

interface RuntimeMonitoringSnapshot {
  entryPointDepositWei: string | null;
  submitterBalanceWei: string | null;
  mempoolDepth: {
    pending: number;
    submitting: number;
    total: number;
  };
  mempoolAgeMs: {
    pendingOldest: number;
    submittingOldest: number;
  };
  mempoolAgeDistribution: {
    pending: Record<string, number>;
    submitting: Record<string, number>;
  };
  userOpsAcceptedTotal: number;
  userOpsIncludedTotal: number;
  userOpsFailedTotal: number;
  acceptanceToInclusionSuccessRate: number;
  averageAcceptanceToInclusionMs: number;
  quoteToSubmissionConversionRate: number;
  simulationFailureReasons: Record<string, number>;
  revertReasons: Record<string, number>;
  unpaidInclusionsTotal: number;
  unpaidGasCostWeiTotal: string | null;
  circuitBreakerOpen: boolean | null;
  circuitBreakerRecentUnpaidOperations: number | null;
  paymasterPolicyStatus: PaymasterPolicyHealth["status"] | null;
  exchangeRateHeadroomBps: number | null;
}

const extractRuntimeMonitoringSnapshot = (
  bundlerHealth: DependencyHealth,
  depositHealth: DepositHealth | undefined,
  policyHealth: PaymasterPolicyHealth | undefined,
  successfulQuoteCount: number,
): RuntimeMonitoringSnapshot => {
  const details = asRecord(bundlerHealth.details);
  const submitter = asRecord(details?.submitter);
  const mempoolDepth = asRecord(details?.mempoolDepth);
  const mempoolAgeMs = asRecord(details?.mempoolAgeMs);
  const mempoolAgeDistribution = asRecord(details?.mempoolAgeDistribution);
  const operationalMetrics = asRecord(details?.operationalMetrics);
  const circuitBreaker = asRecord(details?.circuitBreaker);

  const pendingDepth =
    parseNonNegativeNumber(mempoolDepth?.pending) ??
    parseNonNegativeNumber(details?.pendingUserOperations) ??
    0;
  const submittingDepth =
    parseNonNegativeNumber(mempoolDepth?.submitting) ??
    parseNonNegativeNumber(details?.submittingUserOperations) ??
    0;
  const totalDepth = parseNonNegativeNumber(mempoolDepth?.total) ?? pendingDepth + submittingDepth;

  const acceptedTotal = parseNonNegativeNumber(operationalMetrics?.userOpsAcceptedTotal) ?? 0;
  const includedTotal = parseNonNegativeNumber(operationalMetrics?.userOpsIncludedTotal) ?? 0;
  const failedTotal = parseNonNegativeNumber(operationalMetrics?.userOpsFailedTotal) ?? 0;

  const derivedSuccessRate =
    acceptedTotal === 0 ? 0 : Number((includedTotal / acceptedTotal).toFixed(6));
  const successRate =
    parseNonNegativeNumber(operationalMetrics?.acceptanceToInclusionSuccessRate) ??
    derivedSuccessRate;
  const averageAcceptanceToInclusionMs =
    parseNonNegativeNumber(operationalMetrics?.averageAcceptanceToInclusionMs) ?? 0;

  return {
    entryPointDepositWei: parseUnsignedIntegerString(depositHealth?.balanceWei),
    submitterBalanceWei: parseUnsignedIntegerString(submitter?.lastKnownBalanceWei),
    mempoolDepth: {
      pending: pendingDepth,
      submitting: submittingDepth,
      total: totalDepth,
    },
    mempoolAgeMs: {
      pendingOldest: parseNonNegativeNumber(mempoolAgeMs?.pendingOldest) ?? 0,
      submittingOldest: parseNonNegativeNumber(mempoolAgeMs?.submittingOldest) ?? 0,
    },
    mempoolAgeDistribution: {
      pending: parseNumericRecord(mempoolAgeDistribution?.pending),
      submitting: parseNumericRecord(mempoolAgeDistribution?.submitting),
    },
    userOpsAcceptedTotal: acceptedTotal,
    userOpsIncludedTotal: includedTotal,
    userOpsFailedTotal: failedTotal,
    acceptanceToInclusionSuccessRate: successRate,
    averageAcceptanceToInclusionMs,
    quoteToSubmissionConversionRate:
      successfulQuoteCount === 0 ? 0 : Number((acceptedTotal / successfulQuoteCount).toFixed(6)),
    simulationFailureReasons: parseNumericRecord(operationalMetrics?.simulationFailureReasons),
    revertReasons: parseNumericRecord(operationalMetrics?.revertReasons),
    unpaidInclusionsTotal: parseNonNegativeNumber(operationalMetrics?.unpaidInclusionsTotal) ?? 0,
    unpaidGasCostWeiTotal: parseUnsignedIntegerString(operationalMetrics?.unpaidGasCostWeiTotal),
    circuitBreakerOpen: typeof circuitBreaker?.open === "boolean" ? circuitBreaker.open : null,
    circuitBreakerRecentUnpaidOperations: parseNonNegativeNumber(
      circuitBreaker?.recentUnpaidOperations,
    ),
    paymasterPolicyStatus: policyHealth?.status ?? null,
    exchangeRateHeadroomBps: policyHealth?.headroomBps ?? null,
  };
};

const formatPrometheusLabels = (labels: Record<string, string>): string => {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return "";
  }

  const serialized = entries
    .map(([key, value]) => `${key}="${escapePrometheusLabelValue(value)}"`)
    .join(",");
  return `{${serialized}}`;
};

interface PrometheusSample {
  labels?: Record<string, string>;
  value: number | string;
}

const appendMetricBlock = (
  lines: string[],
  name: string,
  help: string,
  type: "gauge" | "counter",
  samples: PrometheusSample[],
): void => {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} ${type}`);

  for (const sample of samples) {
    const labels = sample.labels ? formatPrometheusLabels(sample.labels) : "";
    lines.push(`${name}${labels} ${sample.value}`);
  }
};

const appendReasonDistribution = (
  lines: string[],
  name: string,
  help: string,
  reasons: Record<string, number>,
): void => {
  const samples = Object.entries(reasons)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, value]) => ({ labels: { reason }, value }));
  if (samples.length > 0) {
    appendMetricBlock(lines, name, help, "gauge", samples);
  }
};

const renderRuntimeMonitoringPrometheus = (snapshot: RuntimeMonitoringSnapshot): string => {
  const lines: string[] = [];

  if (snapshot.entryPointDepositWei !== null) {
    appendMetricBlock(
      lines,
      "api_entrypoint_deposit_wei",
      "Current EntryPoint paymaster deposit balance in wei",
      "gauge",
      [{ value: snapshot.entryPointDepositWei }],
    );
  }

  if (snapshot.submitterBalanceWei !== null) {
    appendMetricBlock(
      lines,
      "api_bundler_submitter_balance_wei",
      "Current bundler submitter ETH balance in wei",
      "gauge",
      [{ value: snapshot.submitterBalanceWei }],
    );
  }

  appendMetricBlock(
    lines,
    "api_bundler_mempool_depth",
    "Current bundler mempool depth by state",
    "gauge",
    [
      { labels: { state: "pending" }, value: snapshot.mempoolDepth.pending },
      { labels: { state: "submitting" }, value: snapshot.mempoolDepth.submitting },
      { labels: { state: "total" }, value: snapshot.mempoolDepth.total },
    ],
  );

  appendMetricBlock(
    lines,
    "api_bundler_mempool_oldest_age_ms",
    "Oldest user operation age in the bundler mempool by state",
    "gauge",
    [
      { labels: { state: "pending" }, value: snapshot.mempoolAgeMs.pendingOldest },
      { labels: { state: "submitting" }, value: snapshot.mempoolAgeMs.submittingOldest },
    ],
  );

  const ageDistributionSamples: PrometheusSample[] = [];
  for (const [state, distribution] of Object.entries(snapshot.mempoolAgeDistribution)) {
    for (const [bucket, value] of Object.entries(distribution).sort()) {
      ageDistributionSamples.push({ labels: { state, bucket }, value });
    }
  }
  if (ageDistributionSamples.length > 0) {
    appendMetricBlock(
      lines,
      "api_bundler_mempool_age_bucket",
      "Bundler mempool age distribution counts by bucket and state",
      "gauge",
      ageDistributionSamples,
    );
  }

  appendMetricBlock(
    lines,
    "api_userop_lifecycle_total",
    "Bundler user operation lifecycle counters since process start",
    "gauge",
    [
      { labels: { stage: "accepted" }, value: snapshot.userOpsAcceptedTotal },
      { labels: { stage: "included" }, value: snapshot.userOpsIncludedTotal },
      { labels: { stage: "failed" }, value: snapshot.userOpsFailedTotal },
    ],
  );

  appendMetricBlock(
    lines,
    "api_userop_acceptance_to_inclusion_success_ratio",
    "Ratio of accepted user operations that reached successful inclusion",
    "gauge",
    [{ value: snapshot.acceptanceToInclusionSuccessRate }],
  );

  appendMetricBlock(
    lines,
    "api_userop_acceptance_to_inclusion_avg_ms",
    "Average milliseconds from acceptance to successful inclusion",
    "gauge",
    [{ value: snapshot.averageAcceptanceToInclusionMs }],
  );

  appendMetricBlock(
    lines,
    "api_quote_to_submission_conversion_ratio",
    "Ratio of successful paymaster quotes to accepted user operations",
    "gauge",
    [{ value: snapshot.quoteToSubmissionConversionRate }],
  );

  appendReasonDistribution(
    lines,
    "api_userop_simulation_failures_total",
    "Distribution of simulation and admission-time failure reasons",
    snapshot.simulationFailureReasons,
  );

  appendReasonDistribution(
    lines,
    "api_userop_revert_reasons_total",
    "Distribution of on-chain handleOps revert reasons",
    snapshot.revertReasons,
  );

  appendMetricBlock(
    lines,
    "api_bundler_unpaid_inclusions_total",
    "Included user operations that left the paymaster or submitter unpaid since bundler start (alert on any increase)",
    "counter",
    [{ value: snapshot.unpaidInclusionsTotal }],
  );

  if (snapshot.unpaidGasCostWeiTotal !== null) {
    appendMetricBlock(
      lines,
      "api_bundler_unpaid_gas_cost_wei_total",
      "Gas cost in wei of unpaid inclusions since bundler start",
      "counter",
      [{ value: snapshot.unpaidGasCostWeiTotal }],
    );
  }

  if (snapshot.circuitBreakerOpen !== null) {
    appendMetricBlock(
      lines,
      "api_bundler_circuit_breaker_open",
      "1 while the bundler's unpaid-inclusion circuit breaker blocks admission and submission",
      "gauge",
      [{ value: snapshot.circuitBreakerOpen ? 1 : 0 }],
    );
  }

  if (snapshot.circuitBreakerRecentUnpaidOperations !== null) {
    appendMetricBlock(
      lines,
      "api_bundler_circuit_breaker_recent_unpaid_operations",
      "Unpaid inclusion events inside the breaker's current window",
      "gauge",
      [{ value: snapshot.circuitBreakerRecentUnpaidOperations }],
    );
  }

  if (snapshot.paymasterPolicyStatus !== null) {
    appendMetricBlock(
      lines,
      "api_paymaster_policy_status",
      "1 for the current on-chain paymaster policy health status (ok when quotes can validate)",
      "gauge",
      [{ labels: { status: snapshot.paymasterPolicyStatus }, value: 1 }],
    );
  }

  if (snapshot.exchangeRateHeadroomBps !== null) {
    appendMetricBlock(
      lines,
      "api_paymaster_exchange_rate_headroom_bps",
      "Signed exchange rate headroom over ServoPaymaster.minExchangeRate in basis points",
      "gauge",
      [{ value: snapshot.exchangeRateHeadroomBps }],
    );
  }

  if (lines.length === 0) {
    return "";
  }

  return `${lines.join("\n")}\n`;
};

const mergeConfig = (base: ApiConfig, override: Partial<ApiConfig> | undefined): ApiConfig => {
  if (override === undefined) {
    return base;
  }

  const mergedTokenAddresses = {
    ...base.paymaster.tokenAddresses,
    ...(override.paymaster?.tokenAddresses ?? {}),
  };

  if (mergedTokenAddresses.taikoMainnet === undefined) {
    delete mergedTokenAddresses.taikoMainnet;
  }

  if (mergedTokenAddresses.taikoHoodi === undefined) {
    delete mergedTokenAddresses.taikoHoodi;
  }

  return {
    ...base,
    ...override,
    rateLimit: {
      ...base.rateLimit,
      ...(override.rateLimit ?? {}),
    },
    clientIp: {
      ...base.clientIp,
      ...(override.clientIp ?? {}),
    },
    paymaster: {
      ...base.paymaster,
      ...(override.paymaster ?? {}),
      tokenAddresses: mergedTokenAddresses,
    },
  };
};

export const createApp = (options: CreateAppOptions = {}): Hono => {
  const mergedConfig = mergeConfig(resolveConfig(), options.config);

  const metrics = options.metrics ?? new MetricsRegistry();
  const bundlerClient =
    options.bundlerClient ??
    new HttpBundlerClient({
      rpcUrl: mergedConfig.bundlerRpcUrl,
      healthUrl: mergedConfig.bundlerHealthUrl,
      timeoutMs: mergedConfig.requestTimeoutMs,
    });

  const paymasterService =
    options.paymasterService ??
    new PaymasterService(bundlerClient, {
      ...mergedConfig.paymaster,
      gasPriceOracle:
        mergedConfig.paymaster.gasPriceOracle ??
        new RpcGasPriceOracle({ rpcUrl: mergedConfig.taikoRpcUrl }),
      tokenStateReader:
        mergedConfig.paymaster.tokenStateReader ??
        new RpcTokenStateReader({ rpcUrl: mergedConfig.taikoRpcUrl }),
      policySource:
        mergedConfig.paymaster.policySource !== undefined
          ? mergedConfig.paymaster.policySource
          : mergedConfig.paymaster.paymasterAddress
            ? new CachedPaymasterPolicySource({
                reader: new RpcPaymasterPolicyReader({ rpcUrl: mergedConfig.taikoRpcUrl }),
                paymasterAddress: mergedConfig.paymaster.paymasterAddress,
                refreshIntervalMs: mergedConfig.policyRefreshIntervalMs,
              })
            : null,
    });

  const rateLimiter =
    options.rateLimiter ??
    new LayeredRateLimiter({
      ip: {
        maxRequestsPerWindow: mergedConfig.rateLimit.maxRequestsPerWindow,
        windowMs: mergedConfig.rateLimit.windowMs,
      },
      sender: {
        maxRequestsPerWindow: mergedConfig.rateLimit.senderMaxRequestsPerWindow,
        windowMs: mergedConfig.rateLimit.windowMs,
      },
      global: {
        maxRequestsPerWindow: mergedConfig.rateLimit.globalMaxRequestsPerWindow,
        windowMs: mergedConfig.rateLimit.windowMs,
      },
      expensiveMethod: {
        maxRequestsPerWindow: mergedConfig.rateLimit.expensiveMethodMaxRequestsPerWindow,
        windowMs: mergedConfig.rateLimit.windowMs,
      },
    });

  const senderChurnTracker =
    options.senderChurnTracker ?? new SenderChurnTracker(mergedConfig.rateLimit.windowMs);

  const entryPointMonitor =
    options.entryPointMonitor === null
      ? undefined
      : (options.entryPointMonitor ??
        (mergedConfig.paymaster.paymasterAddress
          ? new EntryPointMonitor({
              taikoRpcUrl: mergedConfig.taikoRpcUrl,
              paymasterAddress: mergedConfig.paymaster.paymasterAddress,
              lowThresholdWei: mergedConfig.entryPointLowThresholdWei,
              criticalThresholdWei: mergedConfig.entryPointCriticalThresholdWei,
            })
          : undefined));

  const app = new Hono();

  app.use("*", async (c, next) => {
    const startedAt = Date.now();
    const requestId = randomUUID();

    try {
      await next();
    } catch (error) {
      logEvent("error", "request.unhandled_error", {
        requestId,
        path: c.req.path,
        method: c.req.method,
        error: error instanceof Error ? error.message : "unknown_error",
      });

      c.res = c.json(
        {
          error: {
            code: "internal_error",
            message: "Internal server error",
          },
        },
        500,
      );
    } finally {
      const durationMs = Date.now() - startedAt;
      const route = resolveRouteLabel(c.req.path);

      metrics.recordHttp(c.req.method, route, c.res.status, durationMs);

      logEvent("info", "request.completed", {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        durationMs,
      });
    }
  });

  const fetchDependencyHealth = () =>
    Promise.all([
      bundlerClient.health(),
      entryPointMonitor?.checkDeposit() ?? Promise.resolve(undefined),
      paymasterService.getPolicyHealth().catch(
        (error: unknown): PaymasterPolicyHealth => ({
          status: "unavailable",
          alertHeadroomBps: 0,
          error: error instanceof Error ? error.message : "policy_health_failed",
        }),
      ),
    ] as const);

  const isDegraded = (
    bundlerHealth: DependencyHealth,
    depositHealth: DepositHealth | undefined,
    policyHealth: PaymasterPolicyHealth | undefined,
  ): boolean =>
    bundlerHealth.status !== "ok" ||
    depositHealth?.status === "critical" ||
    (policyHealth !== undefined && policyHealth.status !== "ok");

  const dependencySummary = (
    bundlerHealth: DependencyHealth,
    depositHealth: DepositHealth | undefined,
    policyHealth: PaymasterPolicyHealth | undefined,
  ) => ({
    bundler: bundlerHealth,
    ...(depositHealth !== undefined ? { entryPointDeposit: depositHealth } : {}),
    ...(policyHealth !== undefined ? { paymasterPolicy: policyHealth } : {}),
  });

  app.get("/health", async (c) => {
    const [bundlerHealth, depositHealth, policyHealth] = await fetchDependencyHealth();
    const degraded = isDegraded(bundlerHealth, depositHealth, policyHealth);
    if (policyHealth !== undefined && policyHealth.status !== "ok") {
      logEvent("warn", "paymaster.policy_degraded", { ...policyHealth });
    }

    return c.json({
      ...buildHealth("api"),
      status: degraded ? "degraded" : "ok",
      dependencies: dependencySummary(bundlerHealth, depositHealth, policyHealth),
    });
  });

  app.get("/status", async (c) => {
    const [bundlerHealth, depositHealth, policyHealth] = await fetchDependencyHealth();
    const degraded = isDegraded(bundlerHealth, depositHealth, policyHealth);

    return c.json({
      service: "api",
      status: degraded ? "degraded" : "ready",
      dependencies: dependencySummary(bundlerHealth, depositHealth, policyHealth),
      paymaster: paymasterService.getConfigSummary(),
      metrics: metrics.snapshot(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/capabilities", async (c) => c.json(await paymasterService.getCapabilities()));

  app.get("/metrics", async (c) => {
    const [bundlerHealth, depositHealth, policyHealth] = await fetchDependencyHealth();
    const successfulQuotes = metrics.getCounterSum("api_paymaster_quotes_total", {
      result: "ok",
    });
    const runtimeSnapshot = extractRuntimeMonitoringSnapshot(
      bundlerHealth,
      depositHealth,
      policyHealth,
      successfulQuotes,
    );

    c.header("Content-Type", "text/plain; version=0.0.4");
    return c.body(
      `${metrics.renderPrometheus()}${renderRuntimeMonitoringPrometheus(runtimeSnapshot)}`,
    );
  });

  app.get("/openapi.json", (c) => c.json(openApiDocument));

  const rpcBodyTooLarge = (c: Context): Response => {
    metrics.recordRpc("<oversize>", "error");
    return c.json(
      makeJsonRpcError(null, RPC_INVALID_REQUEST, "Request body too large", {
        maxBytes: mergedConfig.rpcMaxBodyBytes,
      }),
      413,
    );
  };

  app.post("/rpc", bodyLimit({ maxSize: mergedConfig.rpcMaxBodyBytes, onError: rpcBodyTooLarge }));

  app.post("/rpc", async (c) => {
    let payload: unknown;

    try {
      payload = await c.req.json();
    } catch (error) {
      // Streamed (chunked) bodies are cut off by bodyLimit mid-read; report that as 413 too.
      if (error instanceof Error && error.name === "BodyLimitError") {
        return rpcBodyTooLarge(c);
      }
      const response = makeJsonRpcError(null, RPC_PARSE_ERROR, "Parse error");
      metrics.recordRpc("<parse>", "error");
      return c.json(response, 200);
    }

    if (!isJsonRpcRequest(payload)) {
      const invalidId: JsonRpcId =
        isObject(payload) &&
        (typeof payload.id === "string" || typeof payload.id === "number" || payload.id === null)
          ? payload.id
          : null;
      const response = makeJsonRpcError(invalidId, RPC_INVALID_REQUEST, "Invalid Request");
      metrics.recordRpc("<invalid>", "error");
      return c.json(response, 200);
    }

    const sender = senderFromRpcPayload(payload);
    const clientIp = resolveClientIp(c, mergedConfig.clientIp);
    const methodLabel = rpcMethodLabel(payload.method);

    // Layered rate limit: IP + sender + global + method budgets
    const rateLimitResult =
      rateLimiter instanceof LayeredRateLimiter
        ? rateLimiter.consume({ ip: clientIp, sender, method: payload.method })
        : rateLimiter.consume(sender === null ? `ip:${clientIp}` : `sender:${sender}`);

    if (!rateLimitResult.allowed) {
      const layer: string =
        "rejectedLayer" in rateLimitResult
          ? String(rateLimitResult.rejectedLayer ?? "unknown")
          : "single";
      const response = makeJsonRpcError(payload.id, RPC_RATE_LIMITED, "Rate limit exceeded", {
        limit: rateLimitResult.limit,
        resetAt: rateLimitResult.resetAt,
      });
      metrics.recordRateLimit("/rpc", layer);
      metrics.recordRpc(methodLabel, "error");

      const result = c.json(response, 200);
      applyRateLimitHeaders(result, rateLimitResult);
      return result;
    }

    // Telemetry only for requests that passed rate limiting, so rejected floods cannot grow state.
    if (sender !== null) {
      metrics.recordSenderChurn(senderChurnTracker.record(clientIp, sender));
    }
    if (EXPENSIVE_METHODS.has(payload.method)) {
      metrics.recordExpensiveMethodRequest(payload.method);
    }

    let rpcResponse: JsonRpcResponse;

    try {
      if (USER_OPERATION_SUBMISSION_METHODS.has(payload.method)) {
        const entryPointArg =
          Array.isArray(payload.params) && payload.params.length >= 2
            ? payload.params[1]
            : undefined;
        paymasterService.validateUserOperationEntryPoint(entryPointArg, payload.method);
      }

      if (payload.method === "eth_chainId") {
        const chainId = paymasterService.getChainId();
        rpcResponse = {
          jsonrpc: "2.0",
          id: payload.id,
          result: `0x${chainId.toString(16)}`,
        } as const;
      } else if (payload.method.startsWith("pm_")) {
        const result = await paymasterService.handleRpc(payload.method, payload.params);
        rpcResponse = {
          jsonrpc: "2.0",
          id: payload.id,
          result,
        } as const;
      } else {
        rpcResponse = await bundlerClient.rpc(payload);
      }
    } catch (error) {
      logEvent("error", "rpc.handler_failure", {
        method: payload.method.slice(0, MAX_CLIENT_ID_LENGTH),
        error: error instanceof Error ? error.message : "rpc_handler_failure",
      });

      let response: JsonRpcFailure;
      if (error instanceof PaymasterRpcError) {
        response = makeJsonRpcError(payload.id, error.code, error.message, error.data);
      } else if (error instanceof Error && isValidationError(error)) {
        response = makeJsonRpcError(payload.id, RPC_INVALID_PARAMS, error.message);
      } else {
        response = makeJsonRpcError(payload.id, RPC_INTERNAL_ERROR, "Internal error", {
          reason: "rpc_handler_failure",
          detail: error instanceof Error ? error.message : undefined,
        });
      }

      metrics.recordRpc(methodLabel, "error");
      const result = c.json(response, 200);
      applyRateLimitHeaders(result, rateLimitResult);
      return result;
    }

    metrics.recordRpc(methodLabel, isJsonRpcFailure(rpcResponse) ? "error" : "ok");

    const result = c.json(rpcResponse, 200);
    applyRateLimitHeaders(result, rateLimitResult);
    return result;
  });

  return app;
};
