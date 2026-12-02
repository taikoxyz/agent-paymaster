import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HexString } from "./index.js";
import { BundlerPersistenceStore } from "./persistence.js";
import { computeSimulationGasLimit } from "./submitter.js";
import {
  createSponsoringService,
  ENTRY_POINT,
  postOpRevertLog,
  receipt,
  ScriptedClient,
  sponsoredOp,
  submitterFor,
  userOperationEventLog,
} from "./test-fixtures.js";

const SENDERS = [
  "0x3333333333333333333333333333333333333333",
  "0x4444444444444444444444444444444444444444",
  "0x5555555555555555555555555555555555555555",
] as HexString[];

const queueOps = async (service: ReturnType<typeof createSponsoringService>, count: number) => {
  const hashes: HexString[] = [];
  for (const sender of SENDERS.slice(0, count)) {
    hashes.push(
      (await service.sendUserOperation(sponsoredOp({ sender }), ENTRY_POINT)) as HexString,
    );
  }
  return hashes;
};

const paidSimulation = (hashes: HexString[]) =>
  hashes.map((hash, index) => userOperationEventLog(hash, true, SENDERS[index]));

const errorLogEvents = (spy: ReturnType<typeof vi.spyOn>, event: string) =>
  spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((entry) => entry.event === event);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("circuit breaker accounting", () => {
  it("counts a reverted bundle as one unpaid event carrying the whole transaction cost", async () => {
    const service = createSponsoringService({
      circuitBreaker: { maxUnpaidOperations: 2, maxUnpaidGasCostWei: 10n ** 18n },
    });
    const client = new ScriptedClient();
    const hashes = await queueOps(service, 3);
    client.simulation = paidSimulation(hashes);
    client.receipt = receipt("reverted", [], {
      gasUsed: 300_000n,
      effectiveGasPrice: 1_000_000_000n,
    });

    await submitterFor(service, client, { maxOperationsPerBundle: 3 }).tick();

    const health = service.getHealth();
    expect(health.circuitBreaker).toMatchObject({
      open: false,
      recentUnpaidOperations: 1,
      recentUnpaidGasCostWei: (300_000n * 1_000_000_000n).toString(),
    });
    expect(health.operationalMetrics).toMatchObject({
      unpaidInclusionsTotal: 1,
      unpaidGasCostWeiTotal: (300_000n * 1_000_000_000n).toString(),
    });
  });

  it.each([
    ["count", { maxUnpaidOperations: 1, maxUnpaidGasCostWei: 10n ** 18n }],
    ["gas cost", { maxUnpaidOperations: 100, maxUnpaidGasCostWei: 1n }],
  ])(
    "counts a reverted bundle that trips the %s threshold once and leaves the next window empty",
    async (_threshold, circuitBreaker) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const service = createSponsoringService({ circuitBreaker });
      const client = new ScriptedClient();
      const hashes = await queueOps(service, 3);
      client.simulation = paidSimulation(hashes);
      client.receipt = receipt("reverted", [], {
        gasUsed: 300_000n,
        effectiveGasPrice: 1_000_000_000n,
      });

      await submitterFor(service, client, { maxOperationsPerBundle: 3 }).tick();

      const health = service.getHealth();
      expect(health.circuitBreaker).toMatchObject({
        open: true,
        recentUnpaidOperations: 0,
        recentUnpaidGasCostWei: "0",
      });
      expect(health.operationalMetrics).toMatchObject({
        unpaidInclusionsTotal: 1,
        unpaidGasCostWeiTotal: (300_000n * 1_000_000_000n).toString(),
      });
      expect(errorLogEvents(errors, "bundler.unpaid_inclusion")).toHaveLength(3);
      expect(errorLogEvents(errors, "bundler.circuit_opened")).toHaveLength(1);
    },
  );

  it("does not carry the rest of a tripping reverted bundle into the window after cooldown", async () => {
    const service = createSponsoringService({
      circuitBreaker: { maxUnpaidOperations: 2, maxUnpaidGasCostWei: 10n ** 18n, cooldownMs: 10 },
    });
    const landPostOpRevert = async (sender: HexString) => {
      const client = new ScriptedClient();
      const hash = (await service.sendUserOperation(
        sponsoredOp({ sender }),
        ENTRY_POINT,
      )) as HexString;
      client.simulation = [userOperationEventLog(hash, true, sender)];
      client.receipt = receipt("success", [
        postOpRevertLog(hash, sender),
        userOperationEventLog(hash, false, sender),
      ]);
      await submitterFor(service, client).tick();
    };

    await landPostOpRevert("0x6666666666666666666666666666666666666666");
    const client = new ScriptedClient();
    const hashes = await queueOps(service, 3);
    client.simulation = paidSimulation(hashes);
    client.receipt = receipt("reverted", [], {
      gasUsed: 300_000n,
      effectiveGasPrice: 1_000_000_000n,
    });
    await submitterFor(service, client, { maxOperationsPerBundle: 3 }).tick();

    expect(service.isCircuitOpen()).toBe(true);
    expect(service.getHealth().circuitBreaker.recentUnpaidOperations).toBe(0);
    expect(service.getHealth().operationalMetrics.unpaidInclusionsTotal).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.isCircuitOpen()).toBe(false);
    await landPostOpRevert("0x7777777777777777777777777777777777777777");

    expect(service.isCircuitOpen()).toBe(false);
    expect(service.getHealth().circuitBreaker.recentUnpaidOperations).toBe(1);
  });

  it("still counts separate unpaid ops in one successful bundle individually", async () => {
    const service = createSponsoringService({ circuitBreaker: { maxUnpaidOperations: 2 } });
    const client = new ScriptedClient();
    const hashes = await queueOps(service, 2);
    client.simulation = paidSimulation(hashes);
    client.receipt = receipt(
      "success",
      hashes.flatMap((hash, index) => [
        postOpRevertLog(hash, SENDERS[index]),
        userOperationEventLog(hash, false, SENDERS[index]),
      ]),
    );

    await submitterFor(service, client, { maxOperationsPerBundle: 2 }).tick();

    expect(service.isCircuitOpen()).toBe(true);
  });

  it("emits an error-level alert for every unpaid inclusion, even below the trip threshold", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = createSponsoringService({ circuitBreaker: { maxUnpaidOperations: 10 } });
    const client = new ScriptedClient();
    const [hash] = await queueOps(service, 1);
    client.simulation = paidSimulation([hash]);
    client.receipt = receipt("success", [
      postOpRevertLog(hash, SENDERS[0]),
      userOperationEventLog(hash, false, SENDERS[0]),
    ]);

    await submitterFor(service, client).tick();

    expect(service.isCircuitOpen()).toBe(false);
    const alerts = errorLogEvents(errors, "bundler.unpaid_inclusion");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      userOpHash: hash,
      sender: SENDERS[0],
      reason: "postop_reverted",
      recentUnpaidOperations: 1,
    });
    expect(service.getHealth().operationalMetrics.unpaidInclusionsTotal).toBe(1);
  });

  it("falls back to the declared gas limit when a reverted receipt has no gasUsed", async () => {
    const service = createSponsoringService({
      circuitBreaker: { maxUnpaidOperations: 100, maxUnpaidGasCostWei: 1n },
    });
    const client = new ScriptedClient();
    const [hash] = await queueOps(service, 1);
    client.simulation = paidSimulation([hash]);
    client.receipt = receipt("reverted", [], { effectiveGasPrice: 2_000_000_000n });

    await submitterFor(service, client).tick();

    const op = service.getUserOperationByHash(hash)!.userOperation;
    const expectedCost = computeSimulationGasLimit([op]) * 2_000_000_000n;
    expect(service.getUserOperationReceipt(hash)?.actualGasCost).toBe(
      `0x${expectedCost.toString(16)}`,
    );
    expect(service.isCircuitOpen()).toBe(true);
  });

  it("falls back to the op's maxFeePerGas when the receipt has no gas price either", async () => {
    const service = createSponsoringService({
      circuitBreaker: { maxUnpaidOperations: 100, maxUnpaidGasCostWei: 1n },
    });
    const client = new ScriptedClient();
    const [hash] = await queueOps(service, 1);
    client.simulation = paidSimulation([hash]);
    client.receipt = receipt("reverted", []);

    await submitterFor(service, client).tick();

    const op = service.getUserOperationByHash(hash)!.userOperation;
    const expectedCost = computeSimulationGasLimit([op]) * BigInt(op.maxFeePerGas);
    expect(service.getUserOperationReceipt(hash)?.actualGasCost).toBe(
      `0x${expectedCost.toString(16)}`,
    );
  });
});

describe("circuit breaker persistence", () => {
  const dirs: string[] = [];
  const stores: BundlerPersistenceStore[] = [];

  const openStore = (dir: string) => {
    const store = new BundlerPersistenceStore(join(dir, "bundler.db"));
    stores.push(store);
    return store;
  };

  const tempDir = () => {
    const dir = join(tmpdir(), `breaker-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const landUnpaid = async (
    service: ReturnType<typeof createSponsoringService>,
    sender: HexString,
  ) => {
    const client = new ScriptedClient();
    const hash = (await service.sendUserOperation(
      sponsoredOp({ sender }),
      ENTRY_POINT,
    )) as HexString;
    client.simulation = [userOperationEventLog(hash, true, sender)];
    client.receipt = receipt("success", [
      postOpRevertLog(hash, sender),
      userOperationEventLog(hash, false, sender),
    ]);
    await submitterFor(service, client).tick();
  };

  it("keeps the breaker open across a restart", async () => {
    const dir = tempDir();
    const config = { circuitBreaker: { maxUnpaidOperations: 1, cooldownMs: 60_000 } };
    const first = createSponsoringService(config, openStore(dir));
    await landUnpaid(first, SENDERS[0]);
    expect(first.isCircuitOpen()).toBe(true);
    stores.pop()?.close();

    const restarted = createSponsoringService(config, openStore(dir));

    expect(restarted.isCircuitOpen()).toBe(true);
    expect(restarted.getHealth().circuitBreaker.open).toBe(true);
    expect(restarted.claimPendingUserOperations(1)).toBeNull();
  });

  it("keeps recent unpaid inclusions across a restart so the window still trips", async () => {
    const dir = tempDir();
    const config = { circuitBreaker: { maxUnpaidOperations: 2 } };
    const first = createSponsoringService(config, openStore(dir));
    await landUnpaid(first, SENDERS[0]);
    expect(first.isCircuitOpen()).toBe(false);
    stores.pop()?.close();

    const restarted = createSponsoringService(config, openStore(dir));
    expect(restarted.getHealth().circuitBreaker.recentUnpaidOperations).toBe(1);
    await landUnpaid(restarted, SENDERS[1]);

    expect(restarted.isCircuitOpen()).toBe(true);
  });

  it("forgets the breaker once its cooldown has passed", async () => {
    const dir = tempDir();
    const config = { circuitBreaker: { maxUnpaidOperations: 1, cooldownMs: 10 } };
    const first = createSponsoringService(config, openStore(dir));
    await landUnpaid(first, SENDERS[0]);
    stores.pop()?.close();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const restarted = createSponsoringService(config, openStore(dir));

    expect(restarted.isCircuitOpen()).toBe(false);
  });
});
