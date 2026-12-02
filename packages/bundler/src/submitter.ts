import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  http,
  isAddress,
  parseAbi,
  toHex,
  type Chain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { hexToBigInt, logEvent, type HexString } from "@agent-paymaster/shared";

import {
  ENTRY_POINT_ABI,
  collectUserOperationExecutions,
  extractBundlerErrorReason,
  packUserOperation,
} from "./entrypoint.js";

import type {
  ClaimedUserOperation,
  ClaimedUserOperations,
  UserOperation,
  UserOperationReceiptLog,
} from "./types.js";
import type { BundlerService } from "./index.js";

export interface SubmissionClient {
  simulateHandleOps(
    entryPoint: HexString,
    operations: ReturnType<typeof packUserOperation>[],
    beneficiary: HexString,
    gas?: bigint,
  ): Promise<{ request: unknown }>;
  submitHandleOps(request: unknown): Promise<HexString>;
  getTransactionReceipt(hash: HexString): Promise<SubmissionReceipt | null>;
  getTransaction(hash: HexString): Promise<{ hash: HexString } | null>;
  getBalance(address: HexString): Promise<bigint>;
  /** Reads ServoPaymaster.isBundlerAllowed(bundler). Optional so test doubles can omit it. */
  isBundlerAllowed?(paymaster: HexString, bundler: HexString): Promise<boolean>;
  /**
   * Simulates handleOps (eth_simulateV1) and returns the emitted logs. handleOps does not revert when a
   * paymaster postOp fails, so this is the only pre-submission signal that an op would go unpaid.
   * Optional so test doubles can omit it; the production client always implements it.
   */
  simulateHandleOpsLogs?(
    entryPoint: HexString,
    operations: ReturnType<typeof packUserOperation>[],
    beneficiary: HexString,
    gas: bigint,
  ): Promise<UserOperationReceiptLog[]>;
  /** Cheap eth_simulateV1 call used to detect that simulation works again with an empty queue. */
  probeSimulation?(): Promise<void>;
}

export interface SubmissionReceipt {
  transactionHash: HexString;
  blockNumber: bigint;
  blockHash: HexString;
  status: "success" | "reverted";
  effectiveGasPrice?: bigint;
  /** Gas used by the whole handleOps transaction; needed to cost reverted bundles. */
  gasUsed?: bigint;
  logs: UserOperationReceiptLog[];
}

interface BundlerSubmitterConfig {
  chainRpcUrl: string;
  privateKey: HexString;
  chain?: Chain;
  pollIntervalMs?: number;
  maxOperationsPerBundle?: number;
  maxInflightTransactions?: number;
  txTimeoutMs?: number;
  beneficiaryAddress?: HexString;
  /** Paymasters whose on-chain bundler allowlist must include the submitter. */
  allowlistPaymasters?: HexString[];
  /** Delay before retrying an op whose handleOps reverts in the postOp simulation. */
  simulationRevertRetryDelayMs?: number;
  /** Simulation reverts after which such an op is failed instead of retried. */
  maxSimulationRevertAttempts?: number;
  client?: SubmissionClient;
}

export interface BundlerSubmitterHealth {
  enabled: boolean;
  status: "ok" | "degraded";
  submitterAddress?: string;
  beneficiaryAddress?: string;
  pollIntervalMs?: number;
  maxOperationsPerBundle?: number;
  maxInflightTransactions?: number;
  inflightTransactions?: number;
  lastKnownBalanceWei?: string;
  lastAttemptAt?: string;
  lastSubmissionAt?: string;
  lastConfirmedAt?: string;
  lastSubmissionTxHash?: string;
  lastError?: string;
  submittedTransactions?: number;
  confirmedTransactions?: number;
}

/** Finalization reasons that mean the sender made Servo pay for an op it did not pay for. */
export const BUNDLE_SUBMISSION_REVERTED_REASON = "bundle_submission_reverted";
export const POST_OP_REVERTED_REASON = "postop_reverted";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const ALLOWLIST_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_SIMULATION_REVERT_RETRY_DELAY_MS = 15_000;
const DEFAULT_MAX_SIMULATION_REVERT_ATTEMPTS = 3;
export const SIMULATION_REVERTED_REASON = "handleops_simulation_reverted";
const DEFAULT_MAX_OPERATIONS_PER_BUNDLE = 1;
const DEFAULT_MAX_INFLIGHT_TRANSACTIONS = 1;
const DEFAULT_TX_TIMEOUT_MS = 180_000;
const DEFAULT_SIMULATION_GAS = 1_500_000n;
const SIMULATION_GAS_MULTIPLIER_NUM = 3n;
const SIMULATION_GAS_MULTIPLIER_DEN = 2n;

export const computeSimulationGasLimit = (userOperations: UserOperation[]): bigint => {
  let totalGas = 0n;

  for (const userOperation of userOperations) {
    const callGasLimit =
      userOperation.callGasLimit !== undefined ? hexToBigInt(userOperation.callGasLimit) : 0n;
    const verificationGasLimit =
      userOperation.verificationGasLimit !== undefined
        ? hexToBigInt(userOperation.verificationGasLimit)
        : 0n;
    const preVerificationGas =
      userOperation.preVerificationGas !== undefined
        ? hexToBigInt(userOperation.preVerificationGas)
        : 0n;
    const paymasterVerificationGasLimit =
      userOperation.paymasterVerificationGasLimit !== undefined
        ? hexToBigInt(userOperation.paymasterVerificationGasLimit)
        : 0n;
    const paymasterPostOpGasLimit =
      userOperation.paymasterPostOpGasLimit !== undefined
        ? hexToBigInt(userOperation.paymasterPostOpGasLimit)
        : 0n;

    totalGas +=
      callGasLimit +
      verificationGasLimit +
      preVerificationGas +
      paymasterVerificationGasLimit +
      paymasterPostOpGasLimit;
  }

  if (totalGas === 0n) {
    return DEFAULT_SIMULATION_GAS;
  }

  return (totalGas * SIMULATION_GAS_MULTIPLIER_NUM) / SIMULATION_GAS_MULTIPLIER_DEN;
};

/** handleOps itself reverted in simulation: an op problem, not a simulator outage. */
export class SimulatedHandleOpsRevertedError extends Error {
  /** Index of the failing op from EntryPoint's FailedOp error, when the revert data decodes. */
  readonly opIndex: number | undefined;

  constructor(opIndex?: number) {
    super("handleOps reverted in eth_simulateV1");
    this.name = "SimulatedHandleOpsRevertedError";
    this.opIndex = opIndex;
  }
}

const decodeFailedOpIndex = (returnData: HexString | undefined): number | undefined => {
  if (returnData === undefined || returnData === "0x") {
    return undefined;
  }
  try {
    const decoded = decodeErrorResult({ abi: ENTRY_POINT_ABI, data: returnData });
    if (decoded.errorName === "FailedOp" || decoded.errorName === "FailedOpWithRevert") {
      return Number(decoded.args[0]);
    }
  } catch {
    // Not an EntryPoint error we can attribute to a single op.
  }
  return undefined;
};

const SUBMISSION_PRIORITY_FEE_WEI = 1_000_000n;
const SIMULATION_BALANCE_WEI = 10n ** 21n;
const PROBE_ADDRESS = "0x000000000000000000000000000000000000bEEF";
const PROBE_LOG_CODE = "0x60006000a000";

interface SimulatedBlock {
  calls?: Array<{
    status: HexString;
    returnData?: HexString;
    logs: Array<{ address: HexString; data: HexString; topics: HexString[] }>;
  }>;
}

const BUNDLER_ALLOWLIST_ABI = parseAbi([
  "function isBundlerAllowed(address bundler) view returns (bool)",
]);

const isNotFoundError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();
  return message.includes("not found") || message.includes("could not be found");
};

const toIsoString = (timestamp: number | null): string | undefined =>
  timestamp === null ? undefined : new Date(timestamp).toISOString();

const uniqueTransactionCount = (operations: ClaimedUserOperation[]): number =>
  new Set(
    operations.flatMap((operation) =>
      operation.submissionTxHash === null ? [] : [operation.submissionTxHash],
    ),
  ).size;

class ViemSubmissionClient implements SubmissionClient {
  private readonly publicClient;
  private readonly walletClient;
  private readonly account;

  constructor(rpcUrl: string, privateKey: HexString, chain?: Chain) {
    this.account = privateKeyToAccount(privateKey);
    this.publicClient = createPublicClient({
      chain,
      transport: http(rpcUrl),
    });
    this.walletClient = createWalletClient({
      chain,
      account: this.account,
      transport: http(rpcUrl),
    });
  }

  get address(): HexString {
    return this.account.address;
  }

  async simulateHandleOps(
    entryPoint: HexString,
    operations: ReturnType<typeof packUserOperation>[],
    beneficiary: HexString,
    gas?: bigint,
  ): Promise<{ request: unknown }> {
    const baseFee = await this.publicClient.getBlock().then((b) => b.baseFeePerGas ?? 10_000_000n);
    const maxPriorityFeePerGas = SUBMISSION_PRIORITY_FEE_WEI;
    const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;

    return this.publicClient.simulateContract({
      account: this.account,
      address: entryPoint,
      abi: ENTRY_POINT_ABI,
      functionName: "handleOps",
      args: [operations, beneficiary],
      gas: gas ?? DEFAULT_SIMULATION_GAS,
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
  }

  async submitHandleOps(request: unknown): Promise<HexString> {
    return (await this.walletClient.writeContract(request as never)) as HexString;
  }

  async getTransactionReceipt(hash: HexString): Promise<SubmissionReceipt | null> {
    try {
      const receipt = await this.publicClient.getTransactionReceipt({ hash });
      return {
        transactionHash: receipt.transactionHash,
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        status: receipt.status,
        effectiveGasPrice: receipt.effectiveGasPrice,
        gasUsed: receipt.gasUsed,
        logs: receipt.logs.map((log) => ({
          address: log.address,
          data: log.data,
          topics: log.topics,
          blockHash: log.blockHash ?? undefined,
          blockNumber: log.blockNumber === null ? undefined : toHex(log.blockNumber),
          transactionHash: log.transactionHash ?? undefined,
          transactionIndex:
            log.transactionIndex === null || log.transactionIndex === undefined
              ? undefined
              : toHex(log.transactionIndex),
          logIndex:
            log.logIndex === null || log.logIndex === undefined ? undefined : toHex(log.logIndex),
          removed: log.removed,
        })),
      };
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }

      throw error;
    }
  }

  async getTransaction(hash: HexString): Promise<{ hash: HexString } | null> {
    try {
      const transaction = await this.publicClient.getTransaction({ hash });
      return { hash: transaction.hash };
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }

      throw error;
    }
  }

  async getBalance(address: HexString): Promise<bigint> {
    return this.publicClient.getBalance({ address });
  }

  async simulateHandleOpsLogs(
    entryPoint: HexString,
    operations: ReturnType<typeof packUserOperation>[],
    beneficiary: HexString,
    gas: bigint,
  ): Promise<UserOperationReceiptLog[]> {
    const data = encodeFunctionData({
      abi: ENTRY_POINT_ABI,
      functionName: "handleOps",
      args: [operations, beneficiary],
    });
    // Make the simulated block look like a real one: current base fee, fee recipient and prevRandao,
    // and the same fee fields the real submission uses, so tx.gasprice / block.basefee match. The
    // submitter's balance is overridden only inside the simulation so a low balance cannot fail it.
    // Still best-effort: an account can branch on fields we cannot pin (e.g. the timestamp) or on
    // state that changes before inclusion; the circuit breaker is the backstop.
    const latest = await this.publicClient.getBlock();
    const baseFeePerGas = latest.baseFeePerGas ?? 0n;
    const blocks = (await this.publicClient.request({
      method: "eth_simulateV1",
      params: [
        {
          blockStateCalls: [
            {
              blockOverrides: {
                baseFeePerGas: toHex(baseFeePerGas),
                feeRecipient: latest.miner,
                ...(latest.mixHash ? { prevRandao: latest.mixHash } : {}),
              },
              stateOverrides: {
                [this.account.address]: { balance: toHex(SIMULATION_BALANCE_WEI) },
              },
              calls: [
                {
                  from: this.account.address,
                  to: entryPoint,
                  data,
                  gas: toHex(gas),
                  maxFeePerGas: toHex(baseFeePerGas * 2n + SUBMISSION_PRIORITY_FEE_WEI),
                  maxPriorityFeePerGas: toHex(SUBMISSION_PRIORITY_FEE_WEI),
                },
              ],
            },
          ],
          validation: false,
        },
        "latest",
      ],
    } as never)) as SimulatedBlock[];

    const call = blocks[0]?.calls?.[0];
    if (call === undefined) {
      throw new Error("eth_simulateV1 returned no call result");
    }
    if (call.status !== "0x1") {
      throw new SimulatedHandleOpsRevertedError(decodeFailedOpIndex(call.returnData));
    }

    return call.logs.map((log) => ({ address: log.address, data: log.data, topics: log.topics }));
  }

  async probeSimulation(): Promise<void> {
    // Calls a stub that emits one log (PUSH1 0 PUSH1 0 LOG0 STOP), so recovery requires the same thing
    // the pre-submission gate needs: a successful call that returns logs.
    const blocks = (await this.publicClient.request({
      method: "eth_simulateV1",
      params: [
        {
          blockStateCalls: [
            {
              stateOverrides: { [PROBE_ADDRESS]: { code: PROBE_LOG_CODE } },
              calls: [{ from: this.account.address, to: PROBE_ADDRESS }],
            },
          ],
          validation: false,
        },
        "latest",
      ],
    } as never)) as SimulatedBlock[];
    const call = blocks[0]?.calls?.[0];
    if (call === undefined || call.status !== "0x1" || call.logs.length === 0) {
      throw new Error("eth_simulateV1 probe did not return logs");
    }
  }

  async isBundlerAllowed(paymaster: HexString, bundler: HexString): Promise<boolean> {
    return this.publicClient.readContract({
      address: paymaster,
      abi: BUNDLER_ALLOWLIST_ABI,
      functionName: "isBundlerAllowed",
      args: [bundler],
    });
  }
}

export class BundlerSubmitter {
  readonly submitterAddress: HexString;
  readonly beneficiaryAddress: HexString;

  private readonly client: SubmissionClient;
  private readonly pollIntervalMs: number;
  private readonly maxOperationsPerBundle: number;
  private readonly maxInflightTransactions: number;
  private readonly txTimeoutMs: number;
  private readonly allowlistPaymasters: HexString[];
  private readonly simulationRevertRetryDelayMs: number;
  private readonly maxSimulationRevertAttempts: number;
  private readonly simulationRevertAttempts = new Map<string, number>();
  private readonly processStartedAt = Date.now();
  private allowlistCheckedAt: number | null = null;
  private allowlistError: string | null = null;
  private simulationPauseReason: string | null = null;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private tickPromise: Promise<void> | null = null;

  private lastKnownBalance: bigint | null = null;
  private lastAttemptAt: number | null = null;
  private lastSubmissionAt: number | null = null;
  private lastConfirmedAt: number | null = null;
  private lastSubmissionTxHash: HexString | null = null;
  private lastError: string | null = null;
  private balanceError: string | null = null;
  private recoveryError: string | null = null;
  private submittedTransactions = 0;
  private confirmedTransactions = 0;

  constructor(
    private readonly service: BundlerService,
    config: BundlerSubmitterConfig,
  ) {
    const client =
      config.client ??
      new ViemSubmissionClient(config.chainRpcUrl, config.privateKey, config.chain);
    if (config.beneficiaryAddress !== undefined && !isAddress(config.beneficiaryAddress)) {
      throw new Error("beneficiaryAddress must be a valid hex address");
    }

    this.client = client;
    this.submitterAddress =
      client instanceof ViemSubmissionClient
        ? client.address
        : privateKeyToAccount(config.privateKey).address;
    this.beneficiaryAddress = config.beneficiaryAddress ?? this.submitterAddress;
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxOperationsPerBundle =
      config.maxOperationsPerBundle ?? DEFAULT_MAX_OPERATIONS_PER_BUNDLE;
    this.maxInflightTransactions =
      config.maxInflightTransactions ?? DEFAULT_MAX_INFLIGHT_TRANSACTIONS;
    this.txTimeoutMs = config.txTimeoutMs ?? DEFAULT_TX_TIMEOUT_MS;
    this.allowlistPaymasters = config.allowlistPaymasters ?? [];
    this.simulationRevertRetryDelayMs =
      config.simulationRevertRetryDelayMs ?? DEFAULT_SIMULATION_REVERT_RETRY_DELAY_MS;
    this.maxSimulationRevertAttempts = Math.max(
      1,
      config.maxSimulationRevertAttempts ?? DEFAULT_MAX_SIMULATION_REVERT_ATTEMPTS,
    );
  }

  start(): void {
    if (this.running) {
      return;
    }

    this.running = true;
    logEvent("info", "bundler.submitter_started", {
      submitterAddress: this.submitterAddress,
      beneficiaryAddress: this.beneficiaryAddress,
      pollIntervalMs: this.pollIntervalMs,
      maxOperationsPerBundle: this.maxOperationsPerBundle,
      maxInflightTransactions: this.maxInflightTransactions,
    });
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getHealth(): BundlerSubmitterHealth {
    const inflight = uniqueTransactionCount(this.service.getSubmittingUserOperations());
    const healthError =
      this.allowlistError ?? this.recoveryError ?? this.lastError ?? this.balanceError;

    return {
      enabled: true,
      status: healthError === null ? "ok" : "degraded",
      submitterAddress: this.submitterAddress,
      beneficiaryAddress: this.beneficiaryAddress,
      pollIntervalMs: this.pollIntervalMs,
      maxOperationsPerBundle: this.maxOperationsPerBundle,
      maxInflightTransactions: this.maxInflightTransactions,
      inflightTransactions: inflight,
      lastKnownBalanceWei: this.lastKnownBalance?.toString(),
      lastAttemptAt: toIsoString(this.lastAttemptAt),
      lastSubmissionAt: toIsoString(this.lastSubmissionAt),
      lastConfirmedAt: toIsoString(this.lastConfirmedAt),
      lastSubmissionTxHash: this.lastSubmissionTxHash ?? undefined,
      lastError: healthError ?? undefined,
      submittedTransactions: this.submittedTransactions,
      confirmedTransactions: this.confirmedTransactions,
    };
  }

  async tick(): Promise<void> {
    if (this.tickPromise !== null) {
      await this.tickPromise;
      return;
    }

    this.tickPromise = this.runTick()
      .catch((error) => {
        this.lastError = extractBundlerErrorReason(error);
        logEvent("error", "bundler.submitter_tick_failed", {
          error: this.lastError,
        });
      })
      .finally(() => {
        this.tickPromise = null;

        if (!this.running) {
          return;
        }

        this.timer = setTimeout(() => {
          void this.tick();
        }, this.pollIntervalMs);
      });

    await this.tickPromise;
  }

  private async runTick(): Promise<void> {
    await this.refreshBalance();
    await this.checkBundlerAllowlist();
    await this.recoverSubmittedTransactions();
    // Runs even while paused so ops whose quotes ran out during a Servo-side hold are finalized
    // promptly, without the reputation penalty a failed simulation would carry.
    this.service.expireHeldUserOperations();

    // Without an allowlist entry every handleOps fails validation (BundlerNotAllowed); keep ops
    // pending instead of burning them as failures until an operator fixes the allowlist.
    if (this.allowlistError !== null) {
      this.service.holdPendingUserOperations("submission_paused");
      return;
    }

    if (
      uniqueTransactionCount(this.service.getSubmittingUserOperations()) >=
      this.maxInflightTransactions
    ) {
      return;
    }

    const claim = this.service.claimPendingUserOperations(this.maxOperationsPerBundle);
    if (!claim) {
      await this.probeSimulationRecovery();
      return;
    }

    await this.submitClaim(claim);
  }

  private async refreshBalance(): Promise<void> {
    try {
      this.lastKnownBalance = await this.client.getBalance(this.submitterAddress);
      this.balanceError = null;
    } catch (error) {
      this.balanceError = extractBundlerErrorReason(error);
      logEvent("warn", "bundler.submitter_balance_check_failed", {
        error: this.balanceError,
      });
    }
  }

  /**
   * Servo quotes only validate when tx.origin is on the paymaster's bundler allowlist. Surface a
   * missing allowlist entry in health instead of failing every bundle silently.
   */
  private async checkBundlerAllowlist(): Promise<void> {
    const client = this.client;
    if (this.allowlistPaymasters.length === 0 || client.isBundlerAllowed === undefined) {
      return;
    }

    const now = Date.now();
    if (
      this.allowlistCheckedAt !== null &&
      now - this.allowlistCheckedAt < ALLOWLIST_CHECK_INTERVAL_MS
    ) {
      return;
    }
    this.allowlistCheckedAt = now;

    try {
      const missing: HexString[] = [];
      for (const paymaster of this.allowlistPaymasters) {
        if (!(await client.isBundlerAllowed(paymaster, this.submitterAddress))) {
          missing.push(paymaster);
        }
      }

      this.allowlistError =
        missing.length === 0
          ? null
          : `submitter ${this.submitterAddress} is not on the bundler allowlist of ${missing.join(", ")}`;
      if (this.allowlistError !== null) {
        logEvent("error", "bundler.submitter_not_allowlisted", {
          submitterAddress: this.submitterAddress,
          paymasters: missing,
        });
      }
    } catch (error) {
      // Fail closed: an unverifiable allowlist means bundles may all fail validation.
      const reason = extractBundlerErrorReason(error);
      this.allowlistError = `bundler allowlist check failed: ${reason}`;
      this.allowlistCheckedAt = null;
      logEvent("warn", "bundler.allowlist_check_failed", { error: reason });
    }

    this.syncSubmissionPause();
  }

  private handleSimulatedRevert(
    claim: ClaimedUserOperations,
    userOpHashes: string[],
    opIndex: number | undefined,
  ): void {
    // Entries normally clear on success or finalization; cap the map if ops leave by other paths.
    if (this.simulationRevertAttempts.size > 1_000) {
      this.simulationRevertAttempts.clear();
    }
    const culprit = opIndex === undefined ? undefined : claim.userOperations[opIndex];
    // Without an attributable index every op in the bundle is a suspect.
    const suspects = culprit === undefined ? claim.userOperations : [culprit];
    const suspectHashes = new Set(suspects.map((operation) => operation.hash));
    this.service.releaseUserOperations(userOpHashes.filter((hash) => !suspectHashes.has(hash)));

    for (const operation of suspects) {
      const attempts = (this.simulationRevertAttempts.get(operation.hash) ?? 0) + 1;
      if (attempts >= this.maxSimulationRevertAttempts) {
        this.simulationRevertAttempts.delete(operation.hash);
        this.service.markUserOperationFailed(operation.hash, SIMULATION_REVERTED_REASON);
      } else {
        this.simulationRevertAttempts.set(operation.hash, attempts);
        this.service.deferUserOperation(operation.hash, this.simulationRevertRetryDelayMs);
      }
      logEvent("warn", "bundler.postop_simulation_reverted", {
        entryPoint: claim.entryPoint,
        userOpHash: operation.hash,
        attempts,
        finalized: attempts >= this.maxSimulationRevertAttempts,
      });
    }
  }

  private clearSimulationPause(): void {
    if (this.simulationPauseReason !== null) {
      this.simulationPauseReason = null;
      this.syncSubmissionPause();
    }
  }

  /**
   * While admission is paused on the simulator, the queue may drain (held ops expire and are finalized
   * as `expired_while_held`), leaving nothing to retry through dropUnpaidOperations. Probe the simulator directly so
   * a recovered RPC reopens admission without a restart.
   */
  private async probeSimulationRecovery(): Promise<void> {
    const client = this.client;
    if (this.simulationPauseReason === null || client.probeSimulation === undefined) {
      return;
    }

    try {
      await client.probeSimulation();
      this.clearSimulationPause();
      logEvent("info", "bundler.postop_simulation_recovered", {});
    } catch (error) {
      this.lastError = `postOp simulation unavailable: ${extractBundlerErrorReason(error)}`;
    }
  }

  /** Admission stays closed while the submitter could not land or verify bundles. */
  private syncSubmissionPause(): void {
    this.service.setSubmissionPauseReason(this.allowlistError ?? this.simulationPauseReason);
  }

  private async recoverSubmittedTransactions(): Promise<void> {
    const submittingOperations = this.service.getSubmittingUserOperations();
    if (submittingOperations.length === 0) {
      this.recoveryError = null;
      return;
    }

    const claimsWithoutTransaction = submittingOperations.filter(
      (operation) => operation.submissionTxHash === null,
    );
    const orphanedClaims = claimsWithoutTransaction.filter(
      (operation) =>
        operation.submissionStartedAt === null ||
        operation.submissionStartedAt < this.processStartedAt,
    );
    if (orphanedClaims.length > 0) {
      this.recoveryError =
        "Recovered submitting user operations without a recorded transaction hash; refusing automatic requeue to avoid duplicate bundle submission";
      logEvent("warn", "bundler.submitter_recovery_blocked_untracked_claims", {
        orphanedOperations: orphanedClaims.length,
        userOpHashes: orphanedClaims.map((operation) => operation.hash),
      });
    } else {
      this.recoveryError = null;
    }

    const staleUntrackedClaims = claimsWithoutTransaction.filter((operation) => {
      if (operation.submissionStartedAt === null) {
        return false;
      }

      if (operation.submissionStartedAt < this.processStartedAt) {
        return false;
      }

      return Date.now() - operation.submissionStartedAt >= this.txTimeoutMs;
    });
    if (staleUntrackedClaims.length > 0) {
      this.service.releaseUserOperations(staleUntrackedClaims.map((operation) => operation.hash));
      logEvent("warn", "bundler.submitter_released_untracked_claims", {
        releasedOperations: staleUntrackedClaims.length,
      });
    }

    const operationsByTransaction = new Map<HexString, ClaimedUserOperation[]>();
    for (const operation of submittingOperations) {
      if (operation.submissionTxHash === null) {
        continue;
      }

      const group = operationsByTransaction.get(operation.submissionTxHash) ?? [];
      group.push(operation);
      operationsByTransaction.set(operation.submissionTxHash, group);
    }

    for (const [transactionHash, operations] of operationsByTransaction.entries()) {
      const receipt = await this.client.getTransactionReceipt(transactionHash);
      if (receipt) {
        this.finalizeSubmittedTransaction(transactionHash, operations, receipt);
        continue;
      }

      const pendingTransaction = await this.client.getTransaction(transactionHash);
      if (pendingTransaction) {
        continue;
      }

      const oldestSubmissionAt = operations.reduce<number | null>((oldest, operation) => {
        if (operation.submissionStartedAt === null) {
          return oldest;
        }

        if (oldest === null || operation.submissionStartedAt < oldest) {
          return operation.submissionStartedAt;
        }

        return oldest;
      }, null);

      if (oldestSubmissionAt === null || Date.now() - oldestSubmissionAt < this.txTimeoutMs) {
        continue;
      }

      this.service.releaseUserOperations(
        operations.map((operation) => operation.hash),
        "submission_dropped",
      );
      this.lastError = `submission transaction ${transactionHash} disappeared before confirmation`;
      logEvent("warn", "bundler.submission_released_stale_transaction", {
        transactionHash,
        releasedOperations: operations.length,
      });
    }
  }

  private async submitClaim(claim: ClaimedUserOperations): Promise<void> {
    this.lastAttemptAt = Date.now();

    const packableOperations: ClaimedUserOperation[] = [];
    const packedOperations: ReturnType<typeof packUserOperation>[] = [];
    for (const operation of claim.userOperations) {
      try {
        packedOperations.push(packUserOperation(operation.userOperation));
        packableOperations.push(operation);
      } catch (error) {
        const reason = extractBundlerErrorReason(error);
        this.service.markUserOperationFailed(operation.hash, reason);
        this.lastError = reason;
        logEvent("warn", "bundler.submission_packing_failed", {
          userOpHash: operation.hash,
          entryPoint: claim.entryPoint,
          reason,
        });
      }
    }

    if (packableOperations.length === 0) {
      return;
    }

    const activeClaim =
      packableOperations.length === claim.userOperations.length
        ? claim
        : {
            entryPoint: claim.entryPoint,
            userOperations: packableOperations,
          };
    const userOpHashes = activeClaim.userOperations.map((operation) => operation.hash);

    const simulationGas = computeSimulationGasLimit(
      activeClaim.userOperations.map((operation) => operation.userOperation),
    );

    let simulation: { request: unknown };
    try {
      simulation = await this.client.simulateHandleOps(
        activeClaim.entryPoint,
        packedOperations,
        this.beneficiaryAddress,
        simulationGas,
      );
    } catch (error) {
      const reason = extractBundlerErrorReason(error);

      if (activeClaim.userOperations.length === 1) {
        this.service.markUserOperationFailed(activeClaim.userOperations[0].hash, reason);
        this.lastError = reason;
        logEvent("warn", "bundler.submission_simulation_failed", {
          userOpHash: activeClaim.userOperations[0].hash,
          entryPoint: activeClaim.entryPoint,
          reason,
        });
        return;
      }

      logEvent("warn", "bundler.bundle_simulation_failed_fallback_single", {
        entryPoint: activeClaim.entryPoint,
        bundledOperations: activeClaim.userOperations.length,
        reason,
      });

      for (let index = 0; index < activeClaim.userOperations.length; index += 1) {
        if (
          this.service.isCircuitOpen() ||
          uniqueTransactionCount(this.service.getSubmittingUserOperations()) >=
            this.maxInflightTransactions
        ) {
          this.service.releaseUserOperations(
            activeClaim.userOperations.slice(index).map((operation) => operation.hash),
            this.service.isCircuitOpen() ? "circuit_open" : "inflight_limit",
          );
          return;
        }

        await this.submitClaim({
          entryPoint: activeClaim.entryPoint,
          userOperations: [activeClaim.userOperations[index]],
        });
      }

      return;
    }

    if (
      !(await this.dropUnpaidOperations(activeClaim, packedOperations, simulationGas, userOpHashes))
    ) {
      return;
    }

    // A sibling bundle finalized earlier in this tick may have opened the breaker after these ops were
    // claimed; never broadcast during cooldown.
    if (this.service.isCircuitOpen()) {
      this.service.releaseUserOperations(userOpHashes, "circuit_open");
      return;
    }

    let transactionHash: HexString;
    try {
      transactionHash = await this.client.submitHandleOps(simulation.request);
    } catch (error) {
      const reason = extractBundlerErrorReason(error);
      this.service.releaseUserOperations(userOpHashes, "submission_send_failed");
      this.lastError = reason;
      logEvent("warn", "bundler.submission_send_failed", {
        entryPoint: activeClaim.entryPoint,
        operationCount: activeClaim.userOperations.length,
        reason,
      });
      return;
    }

    this.service.recordUserOperationsSubmissionTxHash(userOpHashes, transactionHash);
    this.lastError = null;
    this.lastSubmissionAt = Date.now();
    this.lastSubmissionTxHash = transactionHash;
    this.submittedTransactions += 1;
    logEvent("info", "bundler.submission_sent", {
      transactionHash,
      entryPoint: activeClaim.entryPoint,
      operationCount: activeClaim.userOperations.length,
      userOpHashes,
    });

    const receipt = await this.client.getTransactionReceipt(transactionHash);
    if (receipt) {
      this.finalizeSubmittedTransaction(transactionHash, activeClaim.userOperations, receipt);
    }
  }

  /**
   * Returns true when every claimed op would pay the paymaster. Ops whose simulated postOp reverts are
   * failed (and their senders penalized); the rest are released for the next tick. Fails closed: if the
   * simulation cannot run, nothing is sent and admission pauses until it works again.
   *
   * Best-effort only: state can change between this simulation and inclusion (e.g. the account owner
   * moves USDC in a separate transaction). The bundler circuit breaker bounds what still slips through.
   */
  private async dropUnpaidOperations(
    claim: ClaimedUserOperations,
    packedOperations: ReturnType<typeof packUserOperation>[],
    gas: bigint,
    userOpHashes: string[],
  ): Promise<boolean> {
    const client = this.client;
    if (client.simulateHandleOpsLogs === undefined) {
      return true;
    }

    let logs: UserOperationReceiptLog[];
    try {
      logs = await client.simulateHandleOpsLogs(
        claim.entryPoint,
        packedOperations,
        this.beneficiaryAddress,
        gas,
      );
    } catch (error) {
      const reason = extractBundlerErrorReason(error);
      if (error instanceof SimulatedHandleOpsRevertedError) {
        // The simulator works; the op fails in the simulated block. Don't close admission, and don't
        // let it hold the head of the queue: defer the failing op with a bounded retry budget. This is
        // the op's own failure, so it is not a Servo-side hold.
        this.lastError = reason;
        this.handleSimulatedRevert(claim, userOpHashes, error.opIndex);
        return false;
      }
      this.service.releaseUserOperations(userOpHashes, "simulation_unavailable");
      this.lastError = `postOp simulation unavailable: ${reason}`;
      this.simulationPauseReason = this.lastError;
      this.syncSubmissionPause();
      logEvent("warn", "bundler.postop_simulation_failed", {
        entryPoint: claim.entryPoint,
        operationCount: claim.userOperations.length,
        reason,
      });
      return false;
    }

    const executions = collectUserOperationExecutions(claim.entryPoint, logs);
    const missing = claim.userOperations.filter((operation) => !executions.has(operation.hash));
    if (missing.length > 0) {
      // Likely a node/log-shape quirk rather than an attack: hold the ops instead of failing them,
      // and keep admission closed since nothing can pass this gate until the node behaves.
      this.service.releaseUserOperations(userOpHashes, "simulation_incomplete");
      this.lastError = "postOp simulation returned no UserOperationEvent for some ops";
      this.simulationPauseReason = this.lastError;
      this.syncSubmissionPause();
      logEvent("warn", "bundler.postop_simulation_incomplete", {
        userOpHashes: missing.map((operation) => operation.hash),
      });
      return false;
    }

    this.clearSimulationPause();
    for (const hash of userOpHashes) {
      this.simulationRevertAttempts.delete(hash);
    }

    const unpaid = claim.userOperations.filter(
      (operation) => executions.get(operation.hash)?.postOpReverted === true,
    );
    if (unpaid.length === 0) {
      return true;
    }

    const unpaidHashes = new Set(unpaid.map((operation) => operation.hash));
    for (const operation of unpaid) {
      this.service.markUserOperationFailed(operation.hash, POST_OP_REVERTED_REASON);
      logEvent("warn", "bundler.unpaid_operation_dropped", {
        userOpHash: operation.hash,
        sender: operation.userOperation.sender,
        reason: POST_OP_REVERTED_REASON,
      });
    }
    this.service.releaseUserOperations(userOpHashes.filter((hash) => !unpaidHashes.has(hash)));
    return false;
  }

  /**
   * Gas and price paid for a reverted bundle. A receipt missing either is treated as unknown, never as
   * zero: fall back to the declared gas limit (what the submitter sent) and the ops' highest
   * maxFeePerGas, so a malformed receipt cannot hide the loss from the circuit breaker.
   */
  private revertedTransactionCost(
    transactionHash: HexString,
    operations: ClaimedUserOperation[],
    receipt: SubmissionReceipt,
  ): { gasUsed: bigint; gasPrice: bigint } {
    const userOperations = operations.map((operation) => operation.userOperation);
    const gasUsed = receipt.gasUsed ?? computeSimulationGasLimit(userOperations);
    const gasPrice =
      receipt.effectiveGasPrice ??
      userOperations.reduce((highest, userOperation) => {
        const maxFeePerGas = BigInt(userOperation.maxFeePerGas);
        return maxFeePerGas > highest ? maxFeePerGas : highest;
      }, 0n);

    if (receipt.gasUsed === undefined || receipt.effectiveGasPrice === undefined) {
      logEvent("warn", "bundler.receipt_gas_unknown", {
        transactionHash,
        gasUsedMissing: receipt.gasUsed === undefined,
        effectiveGasPriceMissing: receipt.effectiveGasPrice === undefined,
        assumedGasUsed: gasUsed.toString(),
        assumedGasPrice: gasPrice.toString(),
      });
    }

    return { gasUsed, gasPrice };
  }

  private finalizeSubmittedTransaction(
    transactionHash: HexString,
    operations: ClaimedUserOperation[],
    receipt: SubmissionReceipt,
  ): void {
    const effectiveGasPrice =
      receipt.effectiveGasPrice === undefined ? "0x0" : toHex(receipt.effectiveGasPrice);

    if (receipt.status === "reverted") {
      // The submitter paid for the reverted transaction; split its cost across the bundle so the
      // circuit breaker's cost threshold sees the real loss. The breaker groups the shares back into
      // one event by transaction hash.
      const count = BigInt(operations.length);
      const { gasUsed: txGasUsed, gasPrice } = this.revertedTransactionCost(
        transactionHash,
        operations,
        receipt,
      );
      const txGasCost = txGasUsed * gasPrice;
      for (const operation of operations) {
        this.service.finalizeUserOperation(operation.hash, {
          transactionHash,
          blockNumber: Number(receipt.blockNumber),
          blockHash: receipt.blockHash,
          gasUsed: toHex(txGasUsed / count),
          gasCost: toHex(txGasCost / count),
          effectiveGasPrice: toHex(gasPrice),
          success: false,
          reason: BUNDLE_SUBMISSION_REVERTED_REASON,
          logs: receipt.logs,
        });
      }

      this.lastError = `bundle transaction ${transactionHash} reverted`;
      logEvent("error", "bundler.submission_reverted", {
        transactionHash,
        operationCount: operations.length,
      });
      return;
    }

    const executions = collectUserOperationExecutions(operations[0].entryPoint, receipt.logs);
    for (const operation of operations) {
      const execution = executions.get(operation.hash);

      if (!execution) {
        this.service.finalizeUserOperation(operation.hash, {
          transactionHash,
          blockNumber: Number(receipt.blockNumber),
          blockHash: receipt.blockHash,
          gasUsed: "0x0",
          gasCost: "0x0",
          effectiveGasPrice,
          success: false,
          reason: "user_operation_event_missing",
          logs: receipt.logs,
        });
        continue;
      }

      this.service.finalizeUserOperation(operation.hash, {
        transactionHash,
        blockNumber: Number(receipt.blockNumber),
        blockHash: receipt.blockHash,
        gasUsed: toHex(execution.actualGasUsed),
        gasCost: toHex(execution.actualGasCost),
        effectiveGasPrice,
        success: execution.success,
        reason: execution.success
          ? undefined
          : execution.postOpReverted
            ? POST_OP_REVERTED_REASON
            : (execution.revertReason ?? "execution_reverted"),
        logs: receipt.logs,
      });
    }

    this.lastError = null;
    this.lastConfirmedAt = Date.now();
    this.confirmedTransactions += 1;
    logEvent("info", "bundler.submission_confirmed", {
      transactionHash,
      blockNumber: receipt.blockNumber.toString(),
      operationCount: operations.length,
    });
  }
}
