import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPaymasterValidUntil } from "./quote-validity.js";
import { SimulatedHandleOpsRevertedError } from "./submitter.js";
import {
  ENTRY_POINT,
  OTHER_SENDER,
  postOpRevertLog,
  quoteValidUntil,
  receipt,
  rejectionReason,
  ScriptedClient,
  SERVO_PAYMASTER,
  createSponsoringService,
  sponsoredOp,
  submitterFor,
  userOperationEventLog,
} from "./test-fixtures.js";
import type { HexString } from "./index.js";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const nowSeconds = () => Math.floor(Date.now() / 1000);

describe("getPaymasterValidUntil", () => {
  it("decodes validUntil from a Servo ERC-20 mode quote", () => {
    expect(getPaymasterValidUntil(quoteValidUntil(1_234_567))).toBe(1_234_567);
  });

  it("returns null when there is no decodable quote", () => {
    expect(getPaymasterValidUntil(undefined)).toBeNull();
    expect(getPaymasterValidUntil("0x")).toBeNull();
    expect(getPaymasterValidUntil(`0x${"ab".repeat(60)}`)).toBeNull();
  });
});

describe("ops held for Servo-side reasons", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("finalizes an op whose quote expired during a simulation pause without penalizing the sender", async () => {
    const service = createSponsoringService({ reputationThrottleFailures: 1 });
    const client = new ScriptedClient();
    client.simulation = new Error("eth_simulateV1 unavailable");
    const submitter = submitterFor(service, client);
    const op = sponsoredOp({ paymasterAndData: quoteValidUntil(nowSeconds() + 90) });
    await service.sendUserOperation(op, ENTRY_POINT);

    await submitter.tick(); // simulator down: op is held, admission pauses
    expect(service.getPendingUserOperationsCount()).toBe(1);

    vi.setSystemTime(T0 + 120_000); // quote expired while held
    client.simulation = [];
    await submitter.tick();

    expect(service.getPendingUserOperationsCount()).toBe(0);
    expect(client.simulationCalls).toBe(1); // the expired op is never re-simulated
    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      expired_while_held: 1,
    });
    // The sender is not throttled for Servo's outage.
    await expect(
      service.sendUserOperation(
        sponsoredOp({ nonce: "0x2", paymasterAndData: quoteValidUntil(nowSeconds() + 90) }),
        ENTRY_POINT,
      ),
    ).resolves.toMatch(/^0x/);
  });

  it("finalizes ops that expire during a breaker cooldown without penalizing their senders", async () => {
    const service = createSponsoringService({
      reputationThrottleFailures: 1,
      circuitBreaker: { maxUnpaidOperations: 1, cooldownMs: 60_000 },
    });
    const client = new ScriptedClient();
    const submitter = submitterFor(service, client);
    const attackerHash = (await service.sendUserOperation(sponsoredOp(), ENTRY_POINT)) as HexString;
    const honest = sponsoredOp({
      sender: OTHER_SENDER,
      paymasterAndData: quoteValidUntil(nowSeconds() + 90),
    });
    await service.sendUserOperation(honest, ENTRY_POINT);

    // The first op lands unpaid and opens the breaker; the honest op stays queued behind it.
    client.simulation = [userOperationEventLog(attackerHash, true)];
    client.receipt = receipt("success", [
      postOpRevertLog(attackerHash),
      userOperationEventLog(attackerHash, false),
    ]);
    await submitter.tick();
    expect(service.isCircuitOpen()).toBe(true);
    await submitter.tick(); // cooldown: nothing is claimed

    vi.setSystemTime(T0 + 120_000); // honest quote expired; cooldown over
    await submitter.tick();

    expect(service.getPendingUserOperationsCount()).toBe(0);
    expect(client.submitted).toBe(1);
    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      expired_while_held: 1,
    });
    await expect(
      service.sendUserOperation(
        sponsoredOp({
          sender: OTHER_SENDER,
          nonce: "0x2",
          paymasterAndData: quoteValidUntil(nowSeconds() + 90),
        }),
        ENTRY_POINT,
      ),
    ).resolves.toMatch(/^0x/);
  });

  it("finalizes ops that expire while the submitter is not allowlisted without penalty", async () => {
    const service = createSponsoringService({ reputationThrottleFailures: 1 });
    const client = new ScriptedClient();
    client.allowlisted = false;
    const submitter = submitterFor(service, client, {
      allowlistPaymasters: [SERVO_PAYMASTER],
    });
    await service.sendUserOperation(sponsoredOp(), ENTRY_POINT);

    await submitter.tick();
    vi.setSystemTime(T0 + 120_000);
    await submitter.tick();

    expect(service.getPendingUserOperationsCount()).toBe(0);
    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      expired_while_held: 1,
    });
  });

  it("still penalizes a sender whose op fails simulation without having been held", async () => {
    const service = createSponsoringService({ reputationThrottleFailures: 1 });
    const hash = await service.sendUserOperation(sponsoredOp(), ENTRY_POINT);

    service.markUserOperationFailed(hash, "AA23 reverted");

    expect(
      await rejectionReason(service.sendUserOperation(sponsoredOp({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("sender_throttled");
  });

  it("keeps penalizing handleops_simulation_reverted: the revert is attributable to the op", async () => {
    const service = createSponsoringService({ reputationThrottleFailures: 1 });
    const client = new ScriptedClient();
    client.simulation = new SimulatedHandleOpsRevertedError(0);
    await service.sendUserOperation(sponsoredOp(), ENTRY_POINT);

    await submitterFor(service, client, { maxSimulationRevertAttempts: 1 }).tick();

    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      handleops_simulation_reverted: 1,
    });
    expect(
      await rejectionReason(service.sendUserOperation(sponsoredOp({ nonce: "0x2" }), ENTRY_POINT)),
    ).toBe("sender_throttled");
  });

  it("does not penalize a held op whose expired quote fails simulation before the sweep", async () => {
    const service = createSponsoringService({ reputationThrottleFailures: 1 });
    const client = new ScriptedClient();
    client.simulation = new Error("down");
    const hash = await service.sendUserOperation(sponsoredOp(), ENTRY_POINT);
    const submitter = submitterFor(service, client);
    await submitter.tick();

    vi.setSystemTime(T0 + 120_000);
    service.markUserOperationFailed(hash, "AA32 paymaster expired or not due");
    client.simulation = [];
    await submitter.tick(); // simulator recovered: admission reopens

    expect(service.getHealth().operationalMetrics.simulationFailureReasons).toEqual({
      expired_while_held: 1,
    });
    await expect(
      service.sendUserOperation(
        sponsoredOp({ nonce: "0x2", paymasterAndData: quoteValidUntil(nowSeconds() + 90) }),
        ENTRY_POINT,
      ),
    ).resolves.toMatch(/^0x/);
  });
});
