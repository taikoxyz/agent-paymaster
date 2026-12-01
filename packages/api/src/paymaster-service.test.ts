import {
  computeServoPaymasterSigningHash,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "@agent-paymaster/shared";
import {
  concatHex,
  encodeFunctionData,
  maxUint256,
  parseAbi,
  recoverMessageAddress,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import type { BundlerClient } from "./bundler-client.js";
import { callDataGrantsTokenAllowance } from "./paymaster-parsing.js";
import {
  type GasPriceGuidance,
  PaymasterRpcError,
  PaymasterService,
  type PaymasterServiceConfigInput,
} from "./paymaster-service.js";
import { StaticPriceProvider } from "./test-helpers.js";
import type { TokenState, TokenStateReader } from "./token-state.js";

const ENTRY_POINT = "0x0000000071727de22e5e9d8baf0edac6f37da032";
const SIGNER_KEY = `0x${"2".repeat(64)}` as const;
const SIGNER_ADDRESS = privateKeyToAccount(SIGNER_KEY).address;
const PAYMASTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SENDER = "0x1111111111111111111111111111111111111111";

const DEFAULT_ESTIMATE = {
  callGasLimit: "0xd6f8",
  verificationGasLimit: "0x1d4c8",
  preVerificationGas: "0x5274",
  paymasterVerificationGasLimit: "0x1d4c0",
  paymasterPostOpGasLimit: "0x13880",
};

const ACCOUNT_ABI = parseAbi([
  "function execute(address,uint256,bytes)",
  "function executeBatch(address[],uint256[],bytes[])",
]);
const TOKEN_ABI = parseAbi([
  "function permit(address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)",
  "function approve(address spender,uint256 value)",
  "function transfer(address to,uint256 value)",
]);

const transferCall = encodeFunctionData({
  abi: ACCOUNT_ABI,
  functionName: "execute",
  args: [
    TOKEN,
    0n,
    encodeFunctionData({ abi: TOKEN_ABI, functionName: "transfer", args: [SENDER, 1n] }),
  ],
});

const permitFor = (spender: `0x${string}`, value: bigint): `0x${string}` =>
  encodeFunctionData({
    abi: TOKEN_ABI,
    functionName: "permit",
    args: [SENDER, spender, value, maxUint256, 27, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`],
  });

const userOp = (overrides: Record<string, unknown> = {}) => ({
  sender: SENDER,
  nonce: "0x1",
  initCode: "0x",
  callData: transferCall,
  maxFeePerGas: toHex(20_000_000n), // 0.02 gwei
  maxPriorityFeePerGas: toHex(1_000_000n),
  signature: "0x99",
  ...overrides,
});

class StaticBundlerClient implements BundlerClient {
  constructor(private readonly estimate: Record<string, string> = DEFAULT_ESTIMATE) {}

  async rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    return { jsonrpc: "2.0", id: request.id, result: this.estimate };
  }

  async health() {
    return { status: "ok" as const, latencyMs: 0 };
  }
}

class FakeTokenStateReader implements TokenStateReader {
  calls = 0;
  constructor(private readonly state: TokenState | Error) {}

  async getTokenState(): Promise<TokenState> {
    this.calls += 1;
    if (this.state instanceof Error) {
      throw this.state;
    }
    return this.state;
  }
}

const guidance = (suggestedMaxFeePerGas: bigint): GasPriceGuidance => ({
  baseFeePerGas: toHex(suggestedMaxFeePerGas / 2n),
  suggestedMaxFeePerGas: toHex(suggestedMaxFeePerGas),
  suggestedMaxPriorityFeePerGas: toHex(1_000_000n),
  fetchedAt: new Date(0).toISOString(),
});

const RICH: TokenState = { balance: 10n ** 12n, allowance: maxUint256 };

const createService = (
  overrides: PaymasterServiceConfigInput = {},
  estimate: Record<string, string> = DEFAULT_ESTIMATE,
) =>
  new PaymasterService(new StaticBundlerClient(estimate), {
    paymasterAddress: PAYMASTER,
    quoteSignerPrivateKey: SIGNER_KEY,
    tokenAddresses: { taikoMainnet: TOKEN },
    priceProvider: new StaticPriceProvider(3_000_000_000n),
    tokenStateReader: new FakeTokenStateReader(RICH),
    ...overrides,
  });

const rpcError = async (promise: Promise<unknown>): Promise<PaymasterRpcError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PaymasterRpcError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected PaymasterRpcError");
};

/** Recovers the EIP-191 signer of a quote by recomputing Pimlico's custom UserOp hash. */
const recoverQuoteSigner = async (
  op: ReturnType<typeof userOp>,
  result: Record<string, unknown>,
): Promise<string> => {
  const paymasterAndData = result.paymasterAndData as `0x${string}`;
  const signature = `0x${paymasterAndData.slice(-130)}` as `0x${string}`;
  const noSig = paymasterAndData.slice(0, -130) as `0x${string}`;
  const pack = (high: string, low: string) =>
    concatHex([toHex(BigInt(high), { size: 16 }), toHex(BigInt(low), { size: 16 })]);

  const hash = computeServoPaymasterSigningHash({
    userOp: {
      sender: op.sender as `0x${string}`,
      nonce: BigInt(op.nonce),
      initCode: op.initCode as `0x${string}`,
      callData: op.callData as `0x${string}`,
      accountGasLimits: pack(result.verificationGasLimit as string, result.callGasLimit as string),
      preVerificationGas: BigInt(result.preVerificationGas as string),
      gasFees: pack(op.maxPriorityFeePerGas as string, op.maxFeePerGas as string),
    },
    paymasterAndDataNoSig: noSig,
    chainId: 167000,
  });

  return recoverMessageAddress({ message: { raw: hash }, signature });
};

describe("PaymasterService quote hardening", () => {
  it("binds signed quotes to the on-chain bundler allowlist (mode byte 0x02)", async () => {
    const result = (await createService().handleRpc("pm_getPaymasterData", [
      userOp(),
      ENTRY_POINT,
      "taikoMainnet",
    ])) as Record<string, string>;

    expect(result.paymasterData.slice(2, 4)).toBe("02");
  });

  it("signs final quotes with the registered quote signer", async () => {
    const op = userOp();
    const result = (await createService().handleRpc("pm_getPaymasterData", [
      op,
      ENTRY_POINT,
      "taikoMainnet",
    ])) as Record<string, unknown>;

    expect(await recoverQuoteSigner(op, result)).toBe(SIGNER_ADDRESS);
  });

  it("never returns a stub that the quote signer authorised", async () => {
    const op = userOp();
    const result = (await createService().handleRpc("pm_getPaymasterStubData", [
      op,
      ENTRY_POINT,
      "taikoMainnet",
    ])) as Record<string, unknown>;

    expect(result.isStub).toBe(true);
    // Structurally a valid 65-byte signature (gas estimation still works) but from a non-signer key.
    expect((result.paymasterAndData as string).length).toBe(2 + (52 + 118 + 65) * 2);
    expect(await recoverQuoteSigner(op, result)).not.toBe(SIGNER_ADDRESS);
  });

  it.each([
    ["callGasLimit", { ...DEFAULT_ESTIMATE, callGasLimit: toHex(10_000_000n) }],
    ["verificationGasLimit", { ...DEFAULT_ESTIMATE, verificationGasLimit: toHex(5_000_000n) }],
    ["preVerificationGas", { ...DEFAULT_ESTIMATE, preVerificationGas: toHex(100_000_000n) }],
    [
      "paymasterVerificationGasLimit",
      { ...DEFAULT_ESTIMATE, paymasterVerificationGasLimit: toHex(5_000_000n) },
    ],
    [
      "paymasterPostOpGasLimit",
      { ...DEFAULT_ESTIMATE, paymasterPostOpGasLimit: toHex(5_000_000n) },
    ],
  ])("refuses to quote when %s exceeds the sponsorship cap", async (field, estimate) => {
    for (const method of ["pm_getPaymasterData", "pm_getPaymasterStubData"]) {
      const error = await rpcError(
        createService({}, estimate).handleRpc(method, [userOp(), ENTRY_POINT, "taikoMainnet"]),
      );
      expect(error.data).toMatchObject({ reason: "gas_limit_exceeded", field });
    }
  });

  it("honours configured gas limit caps", async () => {
    const service = createService({ gasLimitCaps: { maxCallGasLimit: 10_000n } });
    const error = await rpcError(
      service.handleRpc("pm_getPaymasterData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
    );
    expect(error.data).toMatchObject({ reason: "gas_limit_exceeded", field: "callGasLimit" });
  });

  it("refuses maxFeePerGas above the hard ceiling when guidance is unavailable", async () => {
    const error = await rpcError(
      createService().handleRpc("pm_getPaymasterData", [
        userOp({ maxFeePerGas: toHex(2_000_000_000n), maxPriorityFeePerGas: toHex(1n) }),
        ENTRY_POINT,
        "taikoMainnet",
      ]),
    );
    expect(error.data).toMatchObject({ reason: "max_fee_per_gas_too_high", limit: "0x3b9aca00" });
  });

  it("refuses maxFeePerGas above guidance × multiplier and reports the guidance", async () => {
    const service = createService({
      gasPriceOracle: { getGasPriceGuidance: async () => guidance(21_000_000n) },
    });
    const error = await rpcError(
      service.handleRpc("pm_getPaymasterData", [
        userOp({ maxFeePerGas: toHex(210_000_001n) }),
        ENTRY_POINT,
        "taikoMainnet",
      ]),
    );
    expect(error.data).toMatchObject({
      reason: "max_fee_per_gas_too_high",
      limit: toHex(210_000_000n),
      gasPriceGuidance: { suggestedMaxFeePerGas: toHex(21_000_000n) },
    });

    await expect(
      service.handleRpc("pm_getPaymasterData", [
        userOp({ maxFeePerGas: toHex(210_000_000n) }),
        ENTRY_POINT,
        "taikoMainnet",
      ]),
    ).resolves.toBeDefined();
  });

  it("refuses maxPriorityFeePerGas above maxFeePerGas", async () => {
    const error = await rpcError(
      createService().handleRpc("pm_getPaymasterData", [
        userOp({ maxFeePerGas: toHex(1_000n), maxPriorityFeePerGas: toHex(2_000n) }),
        ENTRY_POINT,
        "taikoMainnet",
      ]),
    );
    expect(error.data).toMatchObject({ reason: "gas_fee_invalid" });
  });

  describe("sender solvency", () => {
    it("refuses to sign when the sender cannot cover maxTokenCost", async () => {
      const service = createService({
        tokenStateReader: new FakeTokenStateReader({ balance: 0n, allowance: maxUint256 }),
      });
      const error = await rpcError(
        service.handleRpc("pm_getPaymasterData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
      );
      expect(error.data).toMatchObject({ reason: "insufficient_token_balance" });
    });

    it("refuses to sign without allowance or an in-op permit to the paymaster", async () => {
      const service = createService({
        tokenStateReader: new FakeTokenStateReader({ balance: RICH.balance, allowance: 0n }),
      });
      const error = await rpcError(
        service.handleRpc("pm_getPaymasterData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
      );
      expect(error.data).toMatchObject({ reason: "insufficient_token_allowance" });
    });

    it("accepts a cold-start op that permits the paymaster inside executeBatch", async () => {
      const service = createService({
        tokenStateReader: new FakeTokenStateReader({ balance: RICH.balance, allowance: 0n }),
      });
      const callData = encodeFunctionData({
        abi: ACCOUNT_ABI,
        functionName: "executeBatch",
        args: [
          [TOKEN, TOKEN],
          [0n, 0n],
          [permitFor(PAYMASTER, maxUint256), "0x1234"],
        ],
      });

      await expect(
        service.handleRpc("pm_getPaymasterData", [
          userOp({ callData }),
          ENTRY_POINT,
          "taikoMainnet",
        ]),
      ).resolves.toMatchObject({ isStub: false });
    });

    it("fails closed when token state cannot be read", async () => {
      const service = createService({
        tokenStateReader: new FakeTokenStateReader(new Error("rpc down")),
      });
      const error = await rpcError(
        service.handleRpc("pm_getPaymasterData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
      );
      expect(error.data).toMatchObject({ reason: "token_state_unavailable" });
    });

    it("does not require funds for stub quotes", async () => {
      const reader = new FakeTokenStateReader({ balance: 0n, allowance: 0n });
      const service = createService({ tokenStateReader: reader });

      await expect(
        service.handleRpc("pm_getPaymasterStubData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
      ).resolves.toMatchObject({ isStub: true });
      expect(reader.calls).toBe(0);
    });
  });
});

describe("callDataGrantsTokenAllowance", () => {
  const query = { token: TOKEN, owner: SENDER, spender: PAYMASTER, minValue: 500n };
  const wrap = (inner: `0x${string}`, target: string = TOKEN) =>
    encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [target, 0n, inner] });
  const approveTo = (spender: `0x${string}`, value: bigint) =>
    encodeFunctionData({ abi: TOKEN_ABI, functionName: "approve", args: [spender, value] });

  it("detects permit and approve calls on the token granting the paymaster enough", () => {
    expect(callDataGrantsTokenAllowance(wrap(permitFor(PAYMASTER, 500n)), query)).toBe(true);
    expect(callDataGrantsTokenAllowance(wrap(approveTo(PAYMASTER, 500n)), query)).toBe(true);
  });

  it("ignores grants to another spender, for too little, or by another owner", () => {
    const other = "0xcccccccccccccccccccccccccccccccccccccccc";
    expect(callDataGrantsTokenAllowance(wrap(permitFor(other, maxUint256)), query)).toBe(false);
    expect(callDataGrantsTokenAllowance(wrap(permitFor(PAYMASTER, 499n)), query)).toBe(false);
    expect(
      callDataGrantsTokenAllowance(wrap(permitFor(PAYMASTER, maxUint256)), {
        ...query,
        owner: other,
      }),
    ).toBe(false);
    expect(callDataGrantsTokenAllowance(transferCall, query)).toBe(false);
  });

  it("ignores grant-shaped bytes that are not a direct call to the token", () => {
    const other = "0xcccccccccccccccccccccccccccccccccccccccc";
    // Same approve bytes, but sent to a different contract.
    expect(callDataGrantsTokenAllowance(wrap(approveTo(PAYMASTER, maxUint256), other), query)).toBe(
      false,
    );
    // Approve bytes smuggled as an argument of an unrelated call to the token.
    const smuggled = encodeFunctionData({
      abi: ACCOUNT_ABI,
      functionName: "execute",
      args: [other, 0n, approveTo(PAYMASTER, maxUint256)],
    });
    expect(callDataGrantsTokenAllowance(wrap(smuggled), query)).toBe(false);
    // Raw bytes that are not account callData at all.
    expect(callDataGrantsTokenAllowance(approveTo(PAYMASTER, maxUint256), query)).toBe(false);
  });
});

describe("gas guidance edge cases", () => {
  it.each([
    ["zero", async () => guidance(0n)],
    ["missing", async () => null],
  ])("refuses to quote when configured guidance is %s", async (_label, getGasPriceGuidance) => {
    const service = createService({ gasPriceOracle: { getGasPriceGuidance } });
    const error = await rpcError(
      service.handleRpc("pm_getPaymasterData", [userOp(), ENTRY_POINT, "taikoMainnet"]),
    );
    expect(error.data).toMatchObject({ reason: "gas_guidance_unavailable" });
  });

  it("requires a token state reader", () => {
    expect(
      () =>
        new PaymasterService(new StaticBundlerClient(), {
          paymasterAddress: PAYMASTER,
          quoteSignerPrivateKey: SIGNER_KEY,
          tokenAddresses: { taikoMainnet: TOKEN },
          priceProvider: new StaticPriceProvider(3_000_000_000n),
        }),
    ).toThrow("tokenStateReader is required");
  });
});
