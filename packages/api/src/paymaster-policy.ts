import { DEFAULT_TAIKO_RPC_URL, type ServoGasLimitCaps } from "@agent-paymaster/shared";
import { createPublicClient, http, parseAbi, type PublicClient } from "viem";

/** Mirrors `ServoPaymaster.SponsorshipLimits`. */
export interface OnChainSponsorshipLimits {
  maxFeePerGas: bigint;
  maxCallGasLimit: bigint;
  maxVerificationGasLimit: bigint;
  maxPreVerificationGas: bigint;
  maxPaymasterVerificationGasLimit: bigint;
  maxPaymasterPostOpGasLimit: bigint;
}

/** The parts of ServoPaymaster's on-chain policy that `getHash` enforces during validation. */
export interface OnChainPaymasterPolicy {
  limits: OnChainSponsorshipLimits;
  settlementToken: string;
  minExchangeRate: bigint;
}

export interface PaymasterPolicyReader {
  readPolicy(paymasterAddress: string): Promise<OnChainPaymasterPolicy>;
}

/** Returns the current policy, or throws when it is unknown. */
export interface PaymasterPolicySource {
  getPolicy(): Promise<OnChainPaymasterPolicy>;
}

export type PaymasterPolicyViolation =
  | { reason: "settlement_policy_unset" }
  | { reason: "settlement_token_mismatch"; settlementToken: string; quotedToken: string }
  | {
      reason: "api_cap_exceeds_onchain_limit";
      field: keyof OnChainSponsorshipLimits;
      apiCap: string;
      onChainLimit: string;
    };

export interface PolicyComparisonInput {
  tokenAddress: string;
  maxFeePerGasWei: bigint;
  gasLimitCaps: ServoGasLimitCaps;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const SERVO_PAYMASTER_POLICY_ABI = parseAbi([
  "function sponsorshipLimits() view returns (uint64 maxFeePerGas, uint32 maxCallGasLimit, uint32 maxVerificationGasLimit, uint32 maxPreVerificationGas, uint32 maxPaymasterVerificationGasLimit, uint32 maxPaymasterPostOpGasLimit)",
  "function settlementToken() view returns (address)",
  "function minExchangeRate() view returns (uint256)",
]);

/**
 * Compares the API's quoting config against the on-chain policy. Any violation means the API could
 * sign quotes that `ServoPaymaster.getHash` rejects, so quoting must stop until config and chain agree.
 */
export const findPolicyViolations = (
  policy: OnChainPaymasterPolicy,
  config: PolicyComparisonInput,
): PaymasterPolicyViolation[] => {
  const violations: PaymasterPolicyViolation[] = [];
  const settlementToken = policy.settlementToken.toLowerCase();

  if (settlementToken === ZERO_ADDRESS) {
    violations.push({ reason: "settlement_policy_unset" });
  } else if (settlementToken !== config.tokenAddress.toLowerCase()) {
    violations.push({
      reason: "settlement_token_mismatch",
      settlementToken: policy.settlementToken,
      quotedToken: config.tokenAddress,
    });
  }

  const caps: Array<[keyof OnChainSponsorshipLimits, bigint]> = [
    ["maxFeePerGas", config.maxFeePerGasWei],
    ["maxCallGasLimit", config.gasLimitCaps.maxCallGasLimit],
    ["maxVerificationGasLimit", config.gasLimitCaps.maxVerificationGasLimit],
    ["maxPreVerificationGas", config.gasLimitCaps.maxPreVerificationGas],
    ["maxPaymasterVerificationGasLimit", config.gasLimitCaps.maxPaymasterVerificationGasLimit],
    ["maxPaymasterPostOpGasLimit", config.gasLimitCaps.maxPaymasterPostOpGasLimit],
  ];
  for (const [field, apiCap] of caps) {
    const onChainLimit = policy.limits[field];
    if (apiCap > onChainLimit) {
      violations.push({
        reason: "api_cap_exceeds_onchain_limit",
        field,
        apiCap: apiCap.toString(),
        onChainLimit: onChainLimit.toString(),
      });
    }
  }

  return violations;
};

interface RpcPaymasterPolicyReaderConfig {
  rpcUrl?: string;
  timeoutMs?: number;
}

export class RpcPaymasterPolicyReader implements PaymasterPolicyReader {
  private readonly client: PublicClient;

  constructor(config: RpcPaymasterPolicyReaderConfig = {}) {
    this.client = createPublicClient({
      transport: http(config.rpcUrl ?? DEFAULT_TAIKO_RPC_URL, {
        timeout: config.timeoutMs ?? 2_000,
      }),
    });
  }

  async readPolicy(paymasterAddress: string): Promise<OnChainPaymasterPolicy> {
    const address = paymasterAddress as `0x${string}`;
    const [limits, settlementToken, minExchangeRate] = await Promise.all([
      this.client.readContract({
        address,
        abi: SERVO_PAYMASTER_POLICY_ABI,
        functionName: "sponsorshipLimits",
      }),
      this.client.readContract({
        address,
        abi: SERVO_PAYMASTER_POLICY_ABI,
        functionName: "settlementToken",
      }),
      this.client.readContract({
        address,
        abi: SERVO_PAYMASTER_POLICY_ABI,
        functionName: "minExchangeRate",
      }),
    ]);

    const [
      maxFeePerGas,
      maxCallGasLimit,
      maxVerificationGasLimit,
      maxPreVerificationGas,
      maxPaymasterVerificationGasLimit,
      maxPaymasterPostOpGasLimit,
    ] = limits;

    return {
      limits: {
        maxFeePerGas,
        maxCallGasLimit: BigInt(maxCallGasLimit),
        maxVerificationGasLimit: BigInt(maxVerificationGasLimit),
        maxPreVerificationGas: BigInt(maxPreVerificationGas),
        maxPaymasterVerificationGasLimit: BigInt(maxPaymasterVerificationGasLimit),
        maxPaymasterPostOpGasLimit: BigInt(maxPaymasterPostOpGasLimit),
      },
      settlementToken,
      minExchangeRate,
    };
  }
}

interface CachedPaymasterPolicySourceConfig {
  reader: PaymasterPolicyReader;
  paymasterAddress: string;
  /** Re-read the chain when the cached policy is older than this. */
  refreshIntervalMs?: number;
  /** After a failed refresh, keep serving the last good policy until it is this old. */
  maxStaleMs?: number;
  nowMs?: () => number;
}

export const DEFAULT_POLICY_REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_POLICY_MAX_STALE_MS = 5 * 60 * 1000;

/**
 * Reads ServoPaymaster's policy at most once per refresh interval. Quotes and /health probes drive the
 * refresh, so an admin change on-chain is picked up within one interval without a restart.
 */
export class CachedPaymasterPolicySource implements PaymasterPolicySource {
  private readonly reader: PaymasterPolicyReader;
  private readonly paymasterAddress: string;
  private readonly refreshIntervalMs: number;
  private readonly maxStaleMs: number;
  private readonly nowMs: () => number;
  private cached: { policy: OnChainPaymasterPolicy; fetchedAt: number } | null = null;
  private inFlight: Promise<OnChainPaymasterPolicy> | null = null;

  constructor(config: CachedPaymasterPolicySourceConfig) {
    this.reader = config.reader;
    this.paymasterAddress = config.paymasterAddress;
    this.refreshIntervalMs = config.refreshIntervalMs ?? DEFAULT_POLICY_REFRESH_INTERVAL_MS;
    this.maxStaleMs = Math.max(
      this.refreshIntervalMs,
      config.maxStaleMs ?? DEFAULT_POLICY_MAX_STALE_MS,
    );
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  async getPolicy(): Promise<OnChainPaymasterPolicy> {
    const cached = this.cached;
    if (cached !== null && this.nowMs() - cached.fetchedAt < this.refreshIntervalMs) {
      return cached.policy;
    }

    this.inFlight ??= this.refresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async refresh(): Promise<OnChainPaymasterPolicy> {
    try {
      const policy = await this.reader.readPolicy(this.paymasterAddress);
      this.cached = { policy, fetchedAt: this.nowMs() };
      return policy;
    } catch (error) {
      const cached = this.cached;
      if (cached !== null && this.nowMs() - cached.fetchedAt < this.maxStaleMs) {
        return cached.policy;
      }
      throw error;
    }
  }
}
