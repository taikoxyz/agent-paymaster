import { packPaymasterAndData } from "@agent-paymaster/shared";
import { encodeAbiParameters, encodeEventTopics, toHex } from "viem";
import { describe, expect, it } from "vitest";

import { collectUserOperationExecutions, ENTRY_POINT_ABI } from "./entrypoint.js";
import {
  type BaseFeeReader,
  BundlerService,
  type HexString,
  type UserOperation,
  type UserOperationReceiptLog,
} from "./index.js";
import { incrementReasonCounter, MAX_DISTINCT_REASONS, OVERFLOW_REASON } from "./metrics.js";
import {
  BundlerSubmitter,
  SimulatedHandleOpsRevertedError,
  type SubmissionClient,
  type SubmissionReceipt,
} from "./submitter.js";

const ENTRY_POINT = "0x0000000071727de22e5e9d8baf0edac6f37da032" as HexString;
const SERVO_PAYMASTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as HexString;
const OTHER_PAYMASTER = "0xcccccccccccccccccccccccccccccccccccccccc" as HexString;
const SENDER = "0x1111111111111111111111111111111111111111" as HexString;
const SUBMITTER_KEY = `0x${"1".repeat(64)}` as HexString;

const sponsoredBy = (paymaster: HexString): HexString =>
  packPaymasterAndData({
    paymaster,
    paymasterVerificationGasLimit: 100_000n,
    paymasterPostOpGasLimit: 50_000n,
    paymasterData: `0x${"ab".repeat(32)}`,
  });

const op = (overrides: Partial<UserOperation> = {}): UserOperation => ({
  sender: SENDER,
  nonce: "0x1",
  initCode: "0x",
  callData: "0x1234",
  callGasLimit: toHex(100_000n),
  verificationGasLimit: toHex(100_000n),
  preVerificationGas: toHex(30_000n),
  maxFeePerGas: toHex(20_000_000n),
  maxPriorityFeePerGas: toHex(1_000_000n),
  paymasterAndData: sponsoredBy(SERVO_PAYMASTER),
  signature: "0x99",
  ...overrides,
});

const fixedBaseFee = (value: bigint | Error): BaseFeeReader => ({
  getBaseFeePerGas: async () => {
    if (value instanceof Error) {
      throw value;
    }
    return value;
  },
});

const createService = (config: ConstructorParameters<typeof BundlerService>[0] = {}) =>
  new BundlerService({
    chainId: 167000,
    entryPoints: [ENTRY_POINT],
    allowedPaymasters: [SERVO_PAYMASTER],
    baseFeeReader: fixedBaseFee(10_000_000n),
    ...config,
  });

const rejectionReason = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return (error as { data?: { reason?: unknown } }).data?.reason;
  }
  throw new Error("expected rejection");
};

describe("bundler admission", () => {
  it("accepts a well-formed Servo-sponsored operation", async () => {
    await expect(createService().sendUserOperation(op(), ENTRY_POINT)).resolves.toMatch(/^0x/);
  });

  it("rejects unsponsored operations so the submitter never fronts unrepaid gas", async () => {
    const service = createService();
    expect(
      await rejectionReason(service.sendUserOperation(op({ paymasterAndData: "0x" }), ENTRY_POINT)),
    ).toBe("paymaster_required");
    expect(
      await rejectionReason(
        service.sendUserOperation(op({ paymasterAndData: undefined }), ENTRY_POINT),
      ),
    ).toBe("paymaster_required");
  });

  it("rejects operations sponsored by another paymaster", async () => {
    expect(
      await rejectionReason(
        createService().sendUserOperation(
          op({ paymasterAndData: sponsoredBy(OTHER_PAYMASTER) }),
          ENTRY_POINT,
        ),
      ),
    ).toBe("paymaster_not_allowed");
  });

  it.each([
    ["callGasLimit", { callGasLimit: toHex(10_000_000n) }],
    ["verificationGasLimit", { verificationGasLimit: toHex(5_000_000n) }],
    ["preVerificationGas", { preVerificationGas: toHex(100_000_000n) }],
  ])("rejects %s above the bundler cap", async (_field, overrides) => {
    expect(
      await rejectionReason(createService().sendUserOperation(op(overrides), ENTRY_POINT)),
    ).toBe("gas_limit_exceeded");
  });

  it("rejects preVerificationGas below the calldata-based minimum", async () => {
    expect(
      await rejectionReason(
        createService().sendUserOperation(op({ preVerificationGas: "0x0" }), ENTRY_POINT),
      ),
    ).toBe("pre_verification_gas_too_low");
  });

  it("rejects maxFeePerGas below the current base fee (including zero)", async () => {
    const service = createService();
    for (const maxFeePerGas of ["0x0", toHex(9_999_999n)] as HexString[]) {
      expect(
        await rejectionReason(
          service.sendUserOperation(op({ maxFeePerGas, maxPriorityFeePerGas: "0x0" }), ENTRY_POINT),
        ),
      ).toBe("max_fee_below_base_fee");
    }
  });

  it("enforces the configured minimum priority fee", async () => {
    const service = createService({ minPriorityFeePerGas: 2_000_000n });
    expect(await rejectionReason(service.sendUserOperation(op(), ENTRY_POINT))).toBe(
      "priority_fee_too_low",
    );
  });

  it("rejects maxPriorityFeePerGas above maxFeePerGas", async () => {
    expect(
      await rejectionReason(
        createService().sendUserOperation(
          op({ maxPriorityFeePerGas: toHex(30_000_000n) }),
          ENTRY_POINT,
        ),
      ),
    ).toBe("gas_fee_invalid");
  });

  it("fails closed when the base fee cannot be read", async () => {
    const service = createService({ baseFeeReader: fixedBaseFee(new Error("rpc down")) });
    expect(await rejectionReason(service.sendUserOperation(op(), ENTRY_POINT))).toBe(
      "base_fee_unavailable",
    );
  });

  it("computes preVerificationGas server-side instead of echoing the caller's value", async () => {
    const estimate = await createService().estimateUserOperationGas(
      op({ preVerificationGas: toHex(100_000_000n) }),
      ENTRY_POINT,
    );
    // 21_000 base + 2 calldata bytes × 4
    expect(estimate.preVerificationGas).toBe(toHex(21_008n));
  });
});

describe("bundler reputation for unpaid operations", () => {
  const userOperationEventLog = (
    userOpHash: HexString,
    success: boolean,
  ): UserOperationReceiptLog => ({
    address: ENTRY_POINT,
    topics: encodeEventTopics({
      abi: ENTRY_POINT_ABI,
      eventName: "UserOperationEvent",
      args: { userOpHash, sender: SENDER, paymaster: SERVO_PAYMASTER },
    }) as HexString[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [1n, success, 1_000n, 100n],
    ),
  });

  const postOpRevertLog = (userOpHash: HexString): UserOperationReceiptLog => ({
    address: ENTRY_POINT,
    topics: encodeEventTopics({
      abi: ENTRY_POINT_ABI,
      eventName: "PostOpRevertReason",
      args: { userOpHash, sender: SENDER },
    }) as HexString[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [1n, "0x"]),
  });

  class ReceiptClient implements SubmissionClient {
    receipt: SubmissionReceipt | null = null;
    allowlisted = true;
    submitted = 0;

    async simulateHandleOps() {
      return { request: {} };
    }
    async submitHandleOps() {
      this.submitted += 1;
      return `0x${"bb".repeat(32)}` as HexString;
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
  }

  const receipt = (
    status: "success" | "reverted",
    logs: UserOperationReceiptLog[],
    cost: { gasUsed?: bigint; effectiveGasPrice?: bigint } = {},
  ): SubmissionReceipt => ({
    transactionHash: `0x${"bb".repeat(32)}`,
    blockNumber: 1n,
    blockHash: `0x${"cc".repeat(32)}`,
    status,
    effectiveGasPrice: cost.effectiveGasPrice ?? 1n,
    gasUsed: cost.gasUsed,
    logs,
  });

  it("marks executions whose postOp reverted", () => {
    const hash = `0x${"dd".repeat(32)}` as HexString;
    const executions = collectUserOperationExecutions(ENTRY_POINT, [
      postOpRevertLog(hash),
      userOperationEventLog(hash, false),
    ]);
    expect(executions.get(hash)?.postOpReverted).toBe(true);
  });

  it.each([
    [
      "postop_reverted",
      (hash: HexString) =>
        receipt("success", [postOpRevertLog(hash), userOperationEventLog(hash, false)]),
    ],
    ["bundle_submission_reverted", () => receipt("reverted", [])],
  ])("penalizes the sender when finalization reason is %s", async (reason, buildReceipt) => {
    const service = createService({ reputationThrottleFailures: 1 });
    const client = new ReceiptClient();
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
    });

    const hash = (await service.sendUserOperation(op(), ENTRY_POINT)) as HexString;
    client.receipt = buildReceipt(hash);
    await submitter.tick();

    expect(service.getUserOperationReceipt(hash)?.reason).toBe(reason);
    expect(
      await rejectionReason(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("sender_throttled");
  });

  class SimulatingClient extends ReceiptClient {
    simulation: UserOperationReceiptLog[] | Error = [];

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

  it("holds ops without pausing admission when handleOps reverts in simulation", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = new SimulatedHandleOpsRevertedError();
    await service.sendUserOperation(op(), ENTRY_POINT);

    await submitterFor(service, client).tick();

    expect(client.submitted).toBe(0);
    expect(service.getPendingUserOperationsCount()).toBe(1);
    await expect(
      service.sendUserOperation(
        op({ sender: "0x6666666666666666666666666666666666666666" }),
        ENTRY_POINT,
      ),
    ).resolves.toMatch(/^0x/);
  });

  class PerSenderSimulatingClient extends ReceiptClient {
    /** Senders whose ops revert handleOps in simulation, and the hashes of healthy ops. */
    reverting = new Set<string>();
    healthy = new Map<string, HexString>();
    revertIndex: number | undefined;

    async simulateHandleOpsLogs(
      _entryPoint: HexString,
      operations: Array<{ sender: string }>,
    ): Promise<UserOperationReceiptLog[]> {
      const badIndex = operations.findIndex((operation) =>
        this.reverting.has(operation.sender.toLowerCase()),
      );
      if (badIndex !== -1) {
        throw new SimulatedHandleOpsRevertedError(this.revertIndex ?? badIndex);
      }
      return operations.map((operation) =>
        userOperationEventLog(this.healthy.get(operation.sender.toLowerCase()) as HexString, true),
      );
    }
  }

  const SENDER_B = "0x7777777777777777777777777777777777777777" as HexString;

  it("lets a healthy op behind a simulation-reverting op reach submission", async () => {
    const service = createService();
    const client = new PerSenderSimulatingClient();
    client.reverting.add(SENDER);
    await service.sendUserOperation(op(), ENTRY_POINT); // older, reverts
    const healthyHash = await service.sendUserOperation(op({ sender: SENDER_B }), ENTRY_POINT);
    client.healthy.set(SENDER_B, healthyHash as HexString);
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      simulationRevertRetryDelayMs: 60_000,
    });

    await submitter.tick(); // claims the reverting op, defers it
    await submitter.tick(); // the healthy op is next

    expect(client.submitted).toBe(1);
    expect(service.getPendingUserOperationsCount()).toBe(1); // only the deferred op remains
  });

  it("fails an op after a bounded number of simulation reverts", async () => {
    const service = createService();
    const client = new PerSenderSimulatingClient();
    client.reverting.add(SENDER);
    await service.sendUserOperation(op(), ENTRY_POINT);
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      simulationRevertRetryDelayMs: 0,
      maxSimulationRevertAttempts: 2,
    });

    await submitter.tick();
    expect(service.getPendingUserOperationsCount()).toBe(1);
    await submitter.tick();

    expect(service.getPendingUserOperationsCount()).toBe(0);
    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      handleops_simulation_reverted: 1,
    });
  });

  it("defers only the op EntryPoint attributes the revert to", async () => {
    const service = createService();
    const client = new PerSenderSimulatingClient();
    client.reverting.add(SENDER_B);
    client.revertIndex = 1;
    await service.sendUserOperation(op(), ENTRY_POINT);
    await service.sendUserOperation(op({ sender: SENDER_B }), ENTRY_POINT);
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      maxOperationsPerBundle: 2,
      simulationRevertRetryDelayMs: 60_000,
    });

    await submitter.tick();

    // The innocent op is immediately claimable again; the attributed one is deferred.
    const claim = service.claimPendingUserOperations(2);
    expect(claim?.userOperations.map((operation) => operation.userOperation.sender)).toEqual([
      SENDER.toLowerCase(),
    ]);
  });

  it("charges the gas of a reverted bundle transaction to the circuit breaker", async () => {
    const service = createService({ circuitBreaker: { maxUnpaidOperations: 100 } });
    const client = new ReceiptClient();
    await service.sendUserOperation(op(), ENTRY_POINT);
    // 1M gas at 2 gwei = 0.002 ETH, the default cost threshold.
    client.receipt = receipt("reverted", [], {
      gasUsed: 1_000_000n,
      effectiveGasPrice: 2_000_000_000n,
    });

    await submitterFor(service, client).tick();

    expect(service.getHealth().circuitBreaker.open).toBe(true);
    expect(
      await rejectionReason(
        service.sendUserOperation(
          op({ sender: "0x2222222222222222222222222222222222222222" }),
          ENTRY_POINT,
        ),
      ),
    ).toBe("circuit_open");
  });

  it("keeps admission paused when simulation recovers but returns incomplete logs", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = new Error("rpc down");
    await service.sendUserOperation(op(), ENTRY_POINT);
    const submitter = submitterFor(service, client);
    await submitter.tick();

    client.simulation = []; // call succeeds, but no UserOperationEvent
    await submitter.tick();

    expect(client.submitted).toBe(0);
    expect(
      await rejectionReason(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("submission_paused");
  });

  it("reopens admission after simulator recovery even when the paused queue has drained", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = new Error("rpc down");
    const hash = await service.sendUserOperation(op(), ENTRY_POINT);
    const submitter = submitterFor(service, client);
    await submitter.tick();

    // The held op expires and is finalized by ordinary validation; nothing is left to retry.
    service.markUserOperationFailed(hash, "AA32 paymaster expired or not due");
    client.simulation = [];
    await submitter.tick();

    await expect(
      service.sendUserOperation(
        op({ sender: "0x4444444444444444444444444444444444444444" }),
        ENTRY_POINT,
      ),
    ).resolves.toMatch(/^0x/);
  });

  it("does not broadcast already-claimed ops once a sibling bundle opens the breaker", async () => {
    class SplittingClient extends ReceiptClient {
      async simulateHandleOps(_entryPoint: HexString, operations: unknown[]) {
        if (operations.length > 1) {
          throw new Error("bundle simulation failed");
        }
        return { request: {} };
      }
    }
    const service = createService({ circuitBreaker: { maxUnpaidOperations: 1 } });
    const client = new SplittingClient();
    client.receipt = receipt("reverted", [], { gasUsed: 100_000n });
    await service.sendUserOperation(op(), ENTRY_POINT);
    await service.sendUserOperation(
      op({ sender: "0x5555555555555555555555555555555555555555" }),
      ENTRY_POINT,
    );
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      maxOperationsPerBundle: 2,
      maxInflightTransactions: 2,
    });

    await submitter.tick();

    expect(client.submitted).toBe(1);
    expect(service.getPendingUserOperationsCount()).toBe(1);
  });

  const submitterFor = (service: BundlerService, client: SubmissionClient) =>
    new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
    });

  it("drops ops whose simulated postOp reverts instead of submitting them", async () => {
    const service = createService({ reputationThrottleFailures: 1 });
    const client = new SimulatingClient();
    const hash = (await service.sendUserOperation(op(), ENTRY_POINT)) as HexString;
    client.simulation = [postOpRevertLog(hash), userOperationEventLog(hash, false)];

    await submitterFor(service, client).tick();

    expect(client.submitted).toBe(0);
    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      postop_reverted: 1,
    });
    expect(
      await rejectionReason(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("sender_throttled");
  });

  it("submits ops whose simulation shows the paymaster gets paid", async () => {
    const service = createService();
    const client = new SimulatingClient();
    const hash = (await service.sendUserOperation(op(), ENTRY_POINT)) as HexString;
    client.simulation = [userOperationEventLog(hash, true)];

    await submitterFor(service, client).tick();

    expect(client.submitted).toBe(1);
  });

  it("fails closed when the postOp simulation cannot run", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = new Error("eth_simulateV1 not supported");
    await service.sendUserOperation(op(), ENTRY_POINT);
    const submitter = submitterFor(service, client);

    await submitter.tick();

    expect(client.submitted).toBe(0);
    expect(service.getPendingUserOperationsCount()).toBe(1);
    expect(submitter.getHealth().lastError).toContain("postOp simulation unavailable");
  });

  it("opens the circuit breaker after unpaid inclusions and closes it after cooldown", async () => {
    const service = createService({
      circuitBreaker: { maxUnpaidOperations: 1, cooldownMs: 20 },
    });
    const client = new ReceiptClient();
    const hash = (await service.sendUserOperation(op(), ENTRY_POINT)) as HexString;
    client.receipt = receipt("success", [
      postOpRevertLog(hash),
      userOperationEventLog(hash, false),
    ]);
    await submitterFor(service, client).tick();

    const otherSender = op({ sender: "0x2222222222222222222222222222222222222222" });
    expect(await rejectionReason(service.sendUserOperation(otherSender, ENTRY_POINT))).toBe(
      "circuit_open",
    );
    expect(service.getHealth()).toMatchObject({
      status: "degraded",
      circuitBreaker: { open: true },
    });
    expect(service.claimPendingUserOperations(1)).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(service.sendUserOperation(otherSender, ENTRY_POINT)).resolves.toMatch(/^0x/);
  });

  it("closes admission while the postOp simulation is unavailable and reopens when it works", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = new Error("eth_simulateV1 not supported");
    const hash = (await service.sendUserOperation(op(), ENTRY_POINT)) as HexString;
    const submitter = submitterFor(service, client);

    await submitter.tick();
    expect(
      await rejectionReason(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("submission_paused");

    // A working simulation on the next tick lands the held op and reopens admission.
    client.simulation = [userOperationEventLog(hash, true)];
    await submitter.tick();
    expect(client.submitted).toBe(1);
    await expect(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)).resolves.toMatch(
      /^0x/,
    );
  });

  it("holds ops when the simulation is missing their UserOperationEvent", async () => {
    const service = createService();
    const client = new SimulatingClient();
    client.simulation = [];
    await service.sendUserOperation(op(), ENTRY_POINT);

    await submitterFor(service, client).tick();

    expect(client.submitted).toBe(0);
    expect(service.getPendingUserOperationsCount()).toBe(1);
  });

  it("holds pending ops and reports degraded health while the submitter is not allowlisted", async () => {
    const client = new ReceiptClient();
    client.allowlisted = false;
    const service = createService();
    await service.sendUserOperation(op(), ENTRY_POINT);
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      allowlistPaymasters: [SERVO_PAYMASTER],
    });

    await submitter.tick();

    expect(submitter.getHealth().status).toBe("degraded");
    expect(submitter.getHealth().lastError).toContain("bundler allowlist");
    expect(client.submitted).toBe(0);
    expect(service.getPendingUserOperationsCount()).toBe(1);
    // Admission closes too, so new ops are not accepted only to expire.
    expect(
      await rejectionReason(service.sendUserOperation(op({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("submission_paused");
  });

  it("pauses when the allowlist cannot be verified", async () => {
    class FailingAllowlistClient extends ReceiptClient {
      async isBundlerAllowed(): Promise<boolean> {
        throw new Error("rpc down");
      }
    }
    const service = createService();
    await service.sendUserOperation(op(), ENTRY_POINT);
    const client = new FailingAllowlistClient();
    const submitter = new BundlerSubmitter(service, {
      chainRpcUrl: "http://127.0.0.1:0",
      privateKey: SUBMITTER_KEY,
      client,
      allowlistPaymasters: [SERVO_PAYMASTER],
    });

    await submitter.tick();

    expect(client.submitted).toBe(0);
    expect(submitter.getHealth().lastError).toContain("allowlist check failed");
  });
});

describe("reason counters", () => {
  it("bounds distinct reasons and strips label-breaking characters", () => {
    const counters = new Map<string, number>();
    for (let index = 0; index < MAX_DISTINCT_REASONS * 4; index += 1) {
      incrementReasonCounter(counters, `revert ${index}`);
    }
    incrementReasonCounter(counters, 'evil"}\nmetric 1\\');

    expect(counters.size).toBeLessThanOrEqual(MAX_DISTINCT_REASONS + 1);
    expect(counters.get(OVERFLOW_REASON)).toBe(MAX_DISTINCT_REASONS * 3 + 1);
    for (const key of counters.keys()) {
      expect(key).not.toMatch(/["\\\s]/);
    }
  });
});
