# Servo — Deployment Reference

> Live deployment details for Servo on Taiko Alethia (mainnet, chain ID 167000).

## Contracts

| Contract                | Address                                      | Purpose                                                                                                                                                                                                           |
| ----------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **EntryPoint v0.7**     | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | Canonical ERC-4337 singleton (same address on every EVM chain). Routes all UserOps: deploys accounts via initCode, validates signatures, calls paymaster, settles gas.                                            |
| **ServoPaymaster**      | `0x15a5451FeDc348312F1B59F7D930D494B7A73393` | Thin wrapper over Pimlico's audited `SingletonPaymasterV7`. Validates off-chain `personal_sign`-signed ERC-20 mode quotes; pulls the actual USDC cost in `_postOp`; admin sweeps pooled USDC via `withdrawToken`. |
| **ServoAccountFactory** | `0x27A8169f8C837D66497b4FD1002ef178F88cc1D6` | Deterministic CREATE2 factory for agent wallets. Deploys the current ServoAccount implementation with ERC-1271 validation and ERC-721 safe-receive support for registry `_safeMint` flows.                        |
| **USDC**                | `0x07d83526730c7438048D55A4fc0b850e2aaB6f0b` | Circle's bridged USDC on Taiko. 6 decimals. Supports both ERC-2612 permit variants (v/r/s and bytes signature).                                                                                                   |

### Paymaster configuration

Servo's off-chain quote generator bounds every quote before signing, and the replacement
`ServoPaymaster` re-checks the critical fields on-chain (see below). The quote generator applies the 5%
surcharge (baked into the signed `exchangeRate`), sets `validUntil = now + PAYMASTER_QUOTE_TTL_SECONDS`
(default 90s), caps gas limits and `maxFeePerGas`, checks the sender's USDC balance/allowance, and
sets `allowAllBundlers = false`.

**Go-live requirement:** the bundler submitter EOA must be allowlisted on the paymaster before quotes
with `allowAllBundlers = false` are served, otherwise every op fails with `BundlerNotAllowed`:

```
cast send $PM "updateBundlerAllowlist(address[],bool)" "[$SUBMITTER]" true   # admin or manager (multisig)
cast call $PM "isBundlerAllowed(address)(bool)" $SUBMITTER                    # must print true
```

The bundler also needs `BUNDLER_ALLOWED_PAYMASTERS` (or `PAYMASTER_ADDRESS`) set, and refuses to
start with a submitter key but no allowed paymaster. Its chain RPC must support `eth_simulateV1`
(used to drop ops whose `postOp` would revert); without it the submitter holds every op and admission
pauses. The circuit breaker (`BUNDLER_CIRCUIT_*`) closes the bundler for everyone after repeated unpaid
inclusions. Its state (open-until plus the recent unpaid inclusions) is stored in the bundler's SQLite
database, so a restart does not clear a cooldown. A reverted bundle counts as one unpaid event however
many ops it carried, and a receipt without `gasUsed` is costed at the declared gas limit instead of zero.

Alerting:

- Every unpaid inclusion logs an error-level `bundler.unpaid_inclusion` event and increments
  `api_bundler_unpaid_inclusions_total` / `api_bundler_unpaid_gas_cost_wei_total`. Alert on any increase:
  a slow leak that stays under the trip thresholds is otherwise invisible.
- `bundler.circuit_opened` logs, `api_bundler_circuit_breaker_open == 1` and `/health`
  `circuitBreaker.open` mean admission and submission are closed.

Ops that Servo holds back (postOp simulation unavailable, breaker cooldown, submitter not allowlisted,
send failures) and whose quotes expire while waiting are finalized as `expired_while_held`. That reason
does not count against the sender's reputation.

The on-chain policy and penalty-hook changes require deploying a new `ServoPaymaster`, funding its
EntryPoint deposit, allowlisting the submitter, and updating `PAYMASTER_ADDRESS` /
`BUNDLER_ALLOWED_PAYMASTERS`.

The paymaster also enforces `sponsorshipLimits` on-chain (default: 1 gwei `maxFeePerGas`, 3M call gas,
1.5M verification gas, 300k `preVerificationGas`, 500k / 200k paymaster gas). Keep them at or above the
API/bundler caps; the admin updates them with `setSponsorshipLimits`.

The API reads `sponsorshipLimits()`, `settlementToken()` and `minExchangeRate()` from the paymaster on
`TAIKO_RPC_URL` (cached for `PAYMASTER_POLICY_REFRESH_MS`, default 30s). It refuses to quote, with an
explicit JSON-RPC error, while:

- the policy cannot be read (`paymaster_policy_unavailable`),
- the settlement token is unset or differs from the configured USDC, or an API cap
  (`PAYMASTER_MAX_*`, `PAYMASTER_MAX_FEE_PER_GAS_WEI`) exceeds its on-chain limit
  (`paymaster_policy_mismatch`, with the offending fields listed),
- the exchange rate it would sign is below `minExchangeRate` (`exchange_rate_below_minimum`).

`/health` and `/status` report `dependencies.paymasterPolicy` and turn `degraded` on any of these, and
also when the signed rate is less than `PAYMASTER_EXCHANGE_RATE_HEADROOM_ALERT_BPS` (default 2000 =
20%) above the floor. `/metrics` exports `api_paymaster_exchange_rate_headroom_bps` and
`api_paymaster_policy_status`.

It also requires a settlement policy: `setSettlementPolicy(USDC, minExchangeRate)` (the deploy script
reads `SETTLEMENT_TOKEN_ADDRESS` and `MIN_EXCHANGE_RATE`). Until it is set, every quote is rejected. Keep
`minExchangeRate` (USDC base units per 1 ETH) safely below the market rate, e.g. `1000000000` for
1000 USDC/ETH, and lower it before ETH falls toward it, or valid quotes start failing. The headroom
alert above is the signal to act.

Prefund is off by design and cannot be turned on by configuration: the contract rejects any quote
whose ERC-20 flags byte is non-zero (`SettlementFlagsForbidden`), and that byte carries Pimlico's
`preFundPresent`, `constantFeePresent` and `recipientPresent` bits. Moving to prefund (or a constant fee
or a separate recipient) later needs a contract change and a `ServoPaymaster` redeploy, not just an API
change.

The currently deployed `0x15a5…3393` predates these on-chain policies; they apply only to the replacement.

Admin / manager roles:

| Role                 | Function                                                                        |
| -------------------- | ------------------------------------------------------------------------------- |
| `DEFAULT_ADMIN_ROLE` | Adds/removes signers, rotates managers, sweeps USDC via `withdrawToken`.        |
| `MANAGER_ROLE`       | Adds/removes signers, updates bundler allowlist, stakes/unstakes on EntryPoint. |

### EntryPoint deposit

The paymaster maintains an ETH deposit in the EntryPoint that reimburses the bundler for gas. Current balance: ~0.005 ETH. If this runs dry, no UserOps can be processed — the paymaster must be topped up via `entryPoint.depositTo{value: ...}(paymasterAddress)`.

## Server-managed accounts

| Account               | Address                                      | Role                                                                                                                                                                                                                                    | Needs ETH?          | Key location                                                                             |
| --------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| **Contract Owner**    | `0x2AB05c081B31B3882C1c0367D9b734e530237B15` | Holds `DEFAULT_ADMIN_ROLE` and `MANAGER_ROLE` on the paymaster. Can add/remove signers, sweep pooled USDC via `withdrawToken()`, and manage the EntryPoint deposit and stake.                                                           | Yes — for admin txs | `~/.config/crypto-wallet-testing/pk.hex`                                                 |
| **Quote Signer**      | `0x208cc91CE369E969d246DeBf2a78f28BdeebB9B8` | Signs EIP-191 `personal_sign` gas quotes over Pimlico's custom UserOp hash. The API holds this key and signs every `pm_getPaymasterData` response. The paymaster contract verifies these signatures on-chain. Never sends transactions. | No                  | `~/.config/servo-quote-signer/pk.hex` → Railway env `PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY` |
| **Bundler Submitter** | `0x2AB05c081B31B3882C1c0367D9b734e530237B15` | Submits `handleOps` transactions to the EntryPoint. Claims UserOps from the mempool, simulates, and sends bundles. **Same key as Contract Owner** (testing wallet).                                                                     | **Yes — critical**  | `~/.config/crypto-wallet-testing/pk.hex` → Railway env `BUNDLER_SUBMITTER_PRIVATE_KEY`   |

### Counterfactual cold-start flow

Fresh Servo accounts do not need ETH. A viem-only client can:

1. Derive the counterfactual account address from `ServoAccountFactory.getAddress(owner, salt)`
2. Fund that undeployed address with USDC
3. Call `pm_getPaymasterStubData` for the intended action
4. If allowance is missing, batch `USDC.permit(MAX_UINT256)` ahead of the real action inside the same account `callData`
5. Call `pm_getPaymasterData` for that exact final UserOperation
6. Submit `eth_sendUserOperation` with `initCode` so deployment, approval, and the real action all happen in one sponsored UserOperation

### ETH flow

```
Agent pays USDC → Paymaster locks USDC
Submitter fronts ETH for handleOps gas → EntryPoint reimburses from Paymaster's ETH deposit
Paymaster settles actual USDC cost in postOp → Refunds surplus USDC to agent
```

The submitter's ETH balance gets replenished by EntryPoint reimbursement after each successful `handleOps`. But it needs enough ETH to front the first transaction's gas (~0.001 ETH per bundle on Taiko).

## Infrastructure

| Service     | Platform       | URL                                                 |
| ----------- | -------------- | --------------------------------------------------- |
| **API**     | Railway        | `https://api-production-cdfe.up.railway.app`        |
| **Bundler** | Railway        | `bundler.railway.internal:3001` (private)           |
| **Web**     | Vercel         | `https://servo.dev` (when Vercel token is valid)    |
| **SQLite**  | Railway volume | `/app/data/servo.db` (shared between API + Bundler) |

### Railway project

- Project ID: `ba002e5e-0684-46e9-8bb4-d3bc2b93fa42`
- Environment: `d8994a62-a7de-4757-bed7-254976521af6`
- API service: `92ee628d-d597-475f-a76e-d0ed3af8b9c9`
- Bundler service: `568568ac-f02e-4156-8325-f3a387dfceef`
