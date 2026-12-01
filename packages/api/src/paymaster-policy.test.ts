import { SERVO_GAS_LIMIT_DEFAULTS } from "@agent-paymaster/shared";
import { describe, expect, it } from "vitest";

import {
  CachedPaymasterPolicySource,
  findPolicyViolations,
  type OnChainPaymasterPolicy,
  type PaymasterPolicyReader,
} from "./paymaster-policy.js";

const PAYMASTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const alignedPolicy = (
  overrides: Partial<OnChainPaymasterPolicy> = {},
): OnChainPaymasterPolicy => ({
  limits: {
    maxFeePerGas: 1_000_000_000n,
    maxCallGasLimit: SERVO_GAS_LIMIT_DEFAULTS.maxCallGasLimit,
    maxVerificationGasLimit: SERVO_GAS_LIMIT_DEFAULTS.maxVerificationGasLimit,
    maxPreVerificationGas: SERVO_GAS_LIMIT_DEFAULTS.maxPreVerificationGas,
    maxPaymasterVerificationGasLimit: SERVO_GAS_LIMIT_DEFAULTS.maxPaymasterVerificationGasLimit,
    maxPaymasterPostOpGasLimit: SERVO_GAS_LIMIT_DEFAULTS.maxPaymasterPostOpGasLimit,
  },
  settlementToken: TOKEN,
  minExchangeRate: 1_000_000_000n,
  ...overrides,
});

class FakeReader implements PaymasterPolicyReader {
  calls = 0;
  failing = false;
  policy = alignedPolicy();

  async readPolicy(): Promise<OnChainPaymasterPolicy> {
    this.calls += 1;
    await Promise.resolve();
    if (this.failing) {
      throw new Error("rpc down");
    }
    return this.policy;
  }
}

describe("CachedPaymasterPolicySource", () => {
  const setup = () => {
    let now = 1_000_000;
    const reader = new FakeReader();
    const source = new CachedPaymasterPolicySource({
      reader,
      paymasterAddress: PAYMASTER,
      refreshIntervalMs: 30_000,
      maxStaleMs: 120_000,
      nowMs: () => now,
    });
    return { reader, source, advance: (ms: number) => (now += ms) };
  };

  it("reads once and serves the cached policy within the refresh interval", async () => {
    const { reader, source, advance } = setup();
    await source.getPolicy();
    advance(29_000);
    await source.getPolicy();
    expect(reader.calls).toBe(1);
  });

  it("re-reads the chain after the refresh interval", async () => {
    const { reader, source, advance } = setup();
    await source.getPolicy();
    reader.policy = alignedPolicy({ minExchangeRate: 5n });
    advance(30_001);
    await expect(source.getPolicy()).resolves.toMatchObject({ minExchangeRate: 5n });
    expect(reader.calls).toBe(2);
  });

  it("shares one in-flight read between concurrent callers", async () => {
    const { reader, source } = setup();
    await Promise.all([source.getPolicy(), source.getPolicy(), source.getPolicy()]);
    expect(reader.calls).toBe(1);
  });

  it("serves the last good policy while a refresh fails, until it is too stale", async () => {
    const { reader, source, advance } = setup();
    await source.getPolicy();
    reader.failing = true;
    advance(60_000);
    await expect(source.getPolicy()).resolves.toMatchObject({ settlementToken: TOKEN });
    advance(61_000);
    await expect(source.getPolicy()).rejects.toThrow("rpc down");
  });

  it("throws when the policy was never read", async () => {
    const { reader, source } = setup();
    reader.failing = true;
    await expect(source.getPolicy()).rejects.toThrow("rpc down");
  });
});

describe("findPolicyViolations", () => {
  const apiConfig = {
    tokenAddress: TOKEN,
    maxFeePerGasWei: 1_000_000_000n,
    gasLimitCaps: { ...SERVO_GAS_LIMIT_DEFAULTS },
  };

  it("returns nothing when API caps fit the on-chain limits", () => {
    expect(findPolicyViolations(alignedPolicy(), apiConfig)).toEqual([]);
  });

  it("flags an unset settlement policy", () => {
    const violations = findPolicyViolations(
      alignedPolicy({ settlementToken: "0x0000000000000000000000000000000000000000" }),
      apiConfig,
    );
    expect(violations).toEqual([{ reason: "settlement_policy_unset" }]);
  });

  it("flags a settlement token that differs from the quoted token", () => {
    const other = "0xcccccccccccccccccccccccccccccccccccccccc";
    expect(findPolicyViolations(alignedPolicy({ settlementToken: other }), apiConfig)).toEqual([
      { reason: "settlement_token_mismatch", settlementToken: other, quotedToken: TOKEN },
    ]);
  });

  it("matches token addresses case-insensitively", () => {
    expect(
      findPolicyViolations(alignedPolicy({ settlementToken: TOKEN.toUpperCase() }), apiConfig),
    ).toEqual([]);
  });

  it("flags every API cap above its on-chain limit", () => {
    const policy = alignedPolicy();
    const violations = findPolicyViolations(
      {
        ...policy,
        limits: { ...policy.limits, maxFeePerGas: 500_000_000n, maxCallGasLimit: 2_000_000n },
      },
      apiConfig,
    );
    expect(violations).toEqual([
      {
        reason: "api_cap_exceeds_onchain_limit",
        field: "maxFeePerGas",
        apiCap: "1000000000",
        onChainLimit: "500000000",
      },
      {
        reason: "api_cap_exceeds_onchain_limit",
        field: "maxCallGasLimit",
        apiCap: "3000000",
        onChainLimit: "2000000",
      },
    ]);
  });
});
