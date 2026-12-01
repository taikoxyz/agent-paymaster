import { encodeServoErc20PaymasterConfig, packPaymasterAndData } from "@agent-paymaster/shared";
import { encodeAbiParameters, encodeEventTopics, toHex } from "viem";

import { ENTRY_POINT_ABI } from "./entrypoint.js";
import { type BaseFeeReader, BundlerService, type HexString } from "./index.js";
import { BundlerSubmitter, type SubmissionClient, type SubmissionReceipt } from "./submitter.js";
import type { UserOperation, UserOperationReceiptLog } from "./types.js";

export const ENTRY_POINT = "0x0000000071727de22e5e9d8baf0edac6f37da032" as HexString;
export const SERVO_PAYMASTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as HexString;
export const USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as HexString;
export const SENDER = "0x1111111111111111111111111111111111111111" as HexString;
export const OTHER_SENDER = "0x2222222222222222222222222222222222222222" as HexString;
export const SUBMITTER_KEY = `0x${"1".repeat(64)}` as HexString;
export const TX_HASH = `0x${"bb".repeat(32)}` as HexString;

/** A Servo ERC-20 mode paymasterAndData whose quote expires at `validUntil` (unix seconds). */
export const quoteValidUntil = (validUntil: number): HexString =>
  packPaymasterAndData({
    paymaster: SERVO_PAYMASTER,
    paymasterVerificationGasLimit: 100_000n,
    paymasterPostOpGasLimit: 50_000n,
    paymasterData: `${encodeServoErc20PaymasterConfig({
      validUntil,
      validAfter: 0,
      token: USDC,
      postOpGas: 50_000n,
      exchangeRate: 3_000_000_000n,
      paymasterValidationGasLimit: 50_000n,
      treasury: SERVO_PAYMASTER,
    })}${"cd".repeat(65)}` as HexString,
  });

export const sponsoredOp = (overrides: Partial<UserOperation> = {}): UserOperation => ({
  sender: SENDER,
  nonce: "0x1",
  initCode: "0x",
  callData: "0x1234",
  callGasLimit: toHex(100_000n),
  verificationGasLimit: toHex(100_000n),
  preVerificationGas: toHex(30_000n),
  maxFeePerGas: toHex(20_000_000n),
  maxPriorityFeePerGas: toHex(1_000_000n),
  paymasterAndData: quoteValidUntil(Math.floor(Date.now() / 1000) + 90),
  signature: "0x99",
  ...overrides,
});

const fixedBaseFee: BaseFeeReader = { getBaseFeePerGas: async () => 10_000_000n };

export const createSponsoringService = (
  config: ConstructorParameters<typeof BundlerService>[0] = {},
  persistence?: ConstructorParameters<typeof BundlerService>[1],
): BundlerService =>
  new BundlerService(
    {
      chainId: 167000,
      entryPoints: [ENTRY_POINT],
      allowedPaymasters: [SERVO_PAYMASTER],
      baseFeeReader: fixedBaseFee,
      ...config,
    },
    persistence,
  );

export const userOperationEventLog = (
  userOpHash: HexString,
  success: boolean,
  sender: HexString = SENDER,
): UserOperationReceiptLog => ({
  address: ENTRY_POINT,
  topics: encodeEventTopics({
    abi: ENTRY_POINT_ABI,
    eventName: "UserOperationEvent",
    args: { userOpHash, sender, paymaster: SERVO_PAYMASTER },
  }) as HexString[],
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
    [1n, success, 1_000n, 100n],
  ),
});

export const postOpRevertLog = (
  userOpHash: HexString,
  sender: HexString = SENDER,
): UserOperationReceiptLog => ({
  address: ENTRY_POINT,
  topics: encodeEventTopics({
    abi: ENTRY_POINT_ABI,
    eventName: "PostOpRevertReason",
    args: { userOpHash, sender },
  }) as HexString[],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [1n, "0x"]),
});

export const receipt = (
  status: "success" | "reverted",
  logs: UserOperationReceiptLog[],
  cost: { gasUsed?: bigint; effectiveGasPrice?: bigint } = {},
): SubmissionReceipt => ({
  transactionHash: TX_HASH,
  blockNumber: 1n,
  blockHash: `0x${"cc".repeat(32)}`,
  status,
  effectiveGasPrice: cost.effectiveGasPrice,
  gasUsed: cost.gasUsed,
  logs,
});

/** Submission client whose receipt, allowlist and eth_simulateV1 results are set by the test. */
export class ScriptedClient implements SubmissionClient {
  receipt: SubmissionReceipt | null = null;
  allowlisted = true;
  submitted = 0;
  simulationCalls = 0;
  /** Logs returned by the postOp simulation, or the error it throws. */
  simulation: UserOperationReceiptLog[] | Error = [];

  async simulateHandleOps() {
    this.simulationCalls += 1;
    return { request: {} };
  }
  async submitHandleOps() {
    this.submitted += 1;
    return TX_HASH;
  }
  async getTransactionReceipt() {
    return this.receipt;
  }
  async getTransaction() {
    return null;
  }
  async getBalance() {
    return 10n ** 18n;
  }
  async isBundlerAllowed() {
    return this.allowlisted;
  }
  async simulateHandleOpsLogs(): Promise<UserOperationReceiptLog[]> {
    if (this.simulation instanceof Error) {
      throw this.simulation;
    }
    return this.simulation;
  }
  async probeSimulation(): Promise<void> {
    if (this.simulation instanceof Error) {
      throw this.simulation;
    }
  }
}

export const submitterFor = (
  service: BundlerService,
  client: SubmissionClient,
  config: Partial<ConstructorParameters<typeof BundlerSubmitter>[1]> = {},
): BundlerSubmitter =>
  new BundlerSubmitter(service, {
    chainRpcUrl: "http://127.0.0.1:0",
    privateKey: SUBMITTER_KEY,
    client,
    ...config,
  });

export const rejectionReason = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return (error as { data?: { reason?: unknown } }).data?.reason;
  }
  throw new Error("expected rejection");
};
