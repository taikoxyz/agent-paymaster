# Agents.md — Servo

> ERC-4337 paymaster + bundler for Taiko. Agents pay gas in USDC, no ETH needed.

**Keep this file and README.md updated when you make architectural, API, config, or deployment changes.** If you add a package, endpoint, env var, or change a core flow — update both files.

## Quick Reference

```
pnpm install          # install all deps
pnpm check            # release verification gate
pnpm build            # build everything (except contracts)
pnpm dev              # run api + bundler + shared in watch mode
pnpm test             # build workspace packages, then run all TypeScript tests
pnpm test:contracts   # Solidity tests (Forge)
pnpm lint             # lint all packages
pnpm release:notes    # print a tagged CHANGELOG.md section
pnpm smoke:deploy     # smoke-test a live API and/or web deployment
pnpm format:write     # auto-format
```

## Monorepo Layout

```
packages/
  api/           → Hono HTTP gateway (quotes, RPC proxy, metrics)  :3000
  bundler/       → ERC-4337 bundler (mempool, auto-submitter, receipts)  :3001
  shared/        → Types + Pimlico ERC-20 paymaster encoding/hashing helpers
  paymaster-contracts/ → Solidity (Foundry): ServoPaymaster (Pimlico SingletonPaymasterV7) + ServoAccount + ServoAccountFactory
  web/           → Next.js 15 landing page (Tailwind 4)
```

**Dependency flow**: `shared` ← `api`, `bundler`. No circular deps.

## Architecture (How It Works)

1. Agent builds a partial UserOp with USDC but no ETH
2. `pm_getPaymasterStubData` via `POST /rpc` → API asks the bundler for best-effort gas limits (`eth_estimateGas` when the sender is already deployed, conservative heuristics otherwise), prices via Chainlink oracle, and returns the paymaster address, token address, and `maxTokenCost`. Stub `paymasterAndData` is signed by a throwaway non-signer key so it estimates like a real quote but can never pass validation
3. If allowance is insufficient, the client signs an EIP-2612 `permit(MAX_UINT256)` and prepends it to the account `callData` in the same cold-start UserOp
4. `pm_getPaymasterData` via `POST /rpc` → API encodes a Pimlico ERC-20 mode paymaster config for the exact final UserOp and returns the `personal_sign`-signed `paymasterAndData` (the 5% Servo surcharge is baked into the signed `exchangeRate`; outer paymaster gas caps stay conservative while the inner billed `postOpGas` is intentionally lower). Before signing, the API enforces gas-limit caps (`SERVO_GAS_LIMIT_DEFAULTS`), caps `maxFeePerGas` at min(`PAYMASTER_MAX_FEE_PER_GAS_WEI`, guidance × `PAYMASTER_MAX_FEE_GUIDANCE_MULTIPLIER`), and checks on-chain that the sender holds `maxTokenCost` USDC and either has the allowance or grants it inside the UserOp (a ServoAccount `execute`/`executeBatch` call to USDC: `permit(sender, paymaster, …)` or `approve(paymaster, …)`). Quotes set `allowAllBundlers = false` (mode byte `0x02`), so only bundler EOAs on `ServoPaymaster`'s on-chain allowlist can land them. The API also reads `ServoPaymaster.sponsorshipLimits()` / `settlementToken()` / `minExchangeRate()` (cached for `PAYMASTER_POLICY_REFRESH_MS`) and refuses to quote (stub or final) while the policy is unreadable (`paymaster_policy_unavailable`), an API cap exceeds its on-chain limit or the token differs (`paymaster_policy_mismatch`), or the signed `exchangeRate` is below `minExchangeRate` (`exchange_rate_below_minimum`); `/health` degrades on any of these and when the headroom over the floor drops under `PAYMASTER_EXCHANGE_RATE_HEADROOM_ALERT_BPS`
5. Agent submits the final UserOp via `POST /rpc` (`eth_sendUserOperation`)
6. Bundler admission requires `paymasterAndData` for an allowed paymaster (`BUNDLER_ALLOWED_PAYMASTERS`), gas limits within caps, `preVerificationGas` ≥ the calldata-based minimum, and `maxFeePerGas` ≥ current base fee + `BUNDLER_MIN_PRIORITY_FEE_PER_GAS`. It queues the UserOp, the submitter loop simulates it, then replays `handleOps` with `eth_simulateV1` (base fee pinned to the current block) and drops any op whose simulated `postOp` reverts (`PostOpRevertReason`, i.e. the paymaster would not be paid) before submitting `handleOps` to EntryPoint (and logs estimate-vs-actual drift when finalized). If that simulation cannot run, nothing is sent and admission pauses. The simulation is best-effort (state can change before inclusion), so a circuit breaker closes admission and submission when included ops still go unpaid (`BUNDLER_CIRCUIT_*`); tripping it stops service for everyone, which is the deliberate tradeoff against deposit loss. Breaker state (open-until + recent unpaid inclusions) is persisted in SQLite; a reverted bundle counts as one unpaid event; every unpaid inclusion logs `bundler.unpaid_inclusion` (error) and bumps `api_bundler_unpaid_inclusions_total`. Ops Servo holds back (simulation pause, breaker cooldown, allowlist pause, send failure) whose quotes expire are finalized as `expired_while_held` without a reputation penalty
7. Pimlico's `SingletonPaymasterV7._validateERC20Mode` verifies the signer and returns a postOp context; no funds are pulled in validation (`preFundInToken = 0`)
8. UserOp executes. Fresh accounts can be funded at the counterfactual address, deployed via `initCode`, approve USDC, and perform the real action in this same operation
9. `_postOp` pulls the final USDC cost from the sender to the treasury (the paymaster contract itself); Pimlico's `_expectedPenaltyGasCost` bills EntryPoint's 10% unused-execution-gas penalty in USDC (EntryPoint charges that penalty to the paymaster deposit after `postOp`), and the operator sweeps accumulated USDC via `ServoPaymaster.withdrawToken`

Bundler lifecycle notes: pending and finalized UserOps are persisted in SQLite so receipt lookups survive restarts, finalized receipt logs remain available via `eth_getUserOperationReceipt`, failed hash-identical retries are requeued, and finalized retention is capped to keep memory bounded. Senders whose ops end in `bundle_submission_reverted` or `postop_reverted` (EntryPoint `PostOpRevertReason`) accrue reputation failures and get throttled/banned.

**Key design decision**: pricing is off-chain (API signs bounded quotes), validation is on-chain (contract checks signature, never calls external oracles). The paymaster contract is Pimlico's audited `SingletonPaymasterV7` pulled in directly from the upstream `pimlicolabs/singleton-paymaster` submodule, wrapped by a `ServoPaymaster.sol` that adds a treasury sweep and otherwise inherits Pimlico's behavior unchanged (including its unused-gas penalty recovery). Signatures are EIP-191 `personal_sign` over Pimlico's custom UserOp hash (not EIP-712).

## API Endpoints

| Method | Path            | Purpose                                    |
| ------ | --------------- | ------------------------------------------ |
| POST   | `/rpc`          | JSON-RPC gateway (`eth_*`, `pm_*` methods) |
| GET    | `/health`       | Aggregate health check                     |
| GET    | `/status`       | Runtime config + dependency status         |
| GET    | `/metrics`      | Prometheus metrics                         |
| GET    | `/openapi.json` | OpenAPI 3.1 spec                           |

Monitoring signals exposed in `/metrics` include submitter ETH balance, mempool depth and age buckets, acceptance-to-inclusion success/latency, quote-to-submission conversion, and failure reason distributions.

`eth_getUserOperationReceipt` returns receipt logs at both the top level (`logs`) and inside the nested transaction receipt (`receipt.logs`) so viem-compatible clients can parse emitted events directly.

## Contracts

**Solidity 0.8.26** with Foundry (optimizer 200 runs, via-ir, Shanghai EVM — matches Taiko's active fork).

- `ServoPaymaster.sol` — imports Pimlico's `SingletonPaymasterV7` directly from the `pimlico-singleton-paymaster` submodule, and adds an admin-gated `withdrawToken` sweep. Pimlico's `_expectedPenaltyGasCost` is inherited unchanged so EntryPoint's unused-gas penalty is recovered in USDC. `getHash` is overridden to enforce Servo's policy on-chain during validation, independently of the quote signer: ERC-20 quotes only (verifying mode rejected), `allowAllBundlers` off, `maxFeePerGas` and every outer and billed gas limit within `sponsorshipLimits` (`setSponsorshipLimits`), and settlement terms fixed — token must equal `settlementToken`, treasury must be the paymaster itself, no constant-fee / recipient / prefund flags (`flags == 0`, so enabling prefund later requires a contract change and redeploy), `exchangeRate` ≥ `minExchangeRate` (`setSettlementPolicy`; unset rejects every quote). A compromised signer can still pick any exchange rate above the floor, long validity windows and which senders to quote. Keep the on-chain limits at or above the API/bundler caps, or valid quotes revert in validation. These contract changes (policy + penalty hook) only apply after deploying a new `ServoPaymaster` and pointing `PAYMASTER_ADDRESS` at it. The off-chain signer sets `treasury = address(this)` so USDC accumulates on the contract.
- `ServoAccount.sol` — canonical single-owner ERC-4337 account with `execute`/`executeBatch`, ERC-1271 validation, and ERC-721 safe-receive. Fresh-account clients use `executeBatch([USDC.permit(...), ...realCalls])` so allowance setup and the real action happen in one UserOp.
- `ServoAccountFactory.sol` — deterministic CREATE2 factory for ServoAccount deployment and address derivation
- `PaymasterStub.sol` — testing stub (in `test/`)
- `Permit4337Account.sol` — smoke-test account (in `test/`)

Contract tests: `cd packages/paymaster-contracts && forge test -vvv`
Gas report: `forge test --gas-report`
Factory deployment script: `script/DeployServoAccountFactory.s.sol`

Submodules (all under `packages/paymaster-contracts/lib/`): `account-abstraction` (v0.7.0), `account-abstraction-v6` (v0.6.0, required by Pimlico's dual-version base), `openzeppelin-contracts` (v5.0.2, matches Pimlico's pin and predates Cancun-only `mcopy`), `pimlico-singleton-paymaster`, `solady`, `forge-std`. Foundry remappings alias `@account-abstraction-v7/`, `@account-abstraction-v6/`, `@openzeppelin-v5.0.2/contracts/`, `solady/`, and `pimlico-singleton-paymaster/` so the upstream Pimlico sources resolve unchanged. Clone with `--recurse-submodules`.

## Environment

Copy `.env.example` → `.env`. Three vars are required to start the API and quote flow:

- `PAYMASTER_QUOTE_SIGNER_PRIVATE_KEY` — signs EIP-191 `personal_sign` quotes
- `PAYMASTER_ADDRESS` — deployed contract address
- `ETHEREUM_MAINNET_RPC_URL` — optional override for Chainlink oracle pricing (defaults to PublicNode public Ethereum RPC if unset)

Optional API hardening:

- `TAIKO_RPC_URL` — Taiko RPC for gas guidance and the pre-signing sender USDC balance/allowance check
- `PAYMASTER_MAX_FEE_PER_GAS_WEI` — hard ceiling on signed `maxFeePerGas` (default `1000000000`, 1 gwei)
- `PAYMASTER_MAX_FEE_GUIDANCE_MULTIPLIER` — max `maxFeePerGas` as a multiple of `suggestedMaxFeePerGas` (default `10`)
- `PAYMASTER_MAX_CALL_GAS_LIMIT` / `PAYMASTER_MAX_VERIFICATION_GAS_LIMIT` / `PAYMASTER_MAX_PRE_VERIFICATION_GAS` — quote gas caps (defaults `3000000` / `1500000` / `300000`)
- `TRUSTED_PROXY_HOPS` — reverse proxies that append to `X-Forwarded-For`; the client IP is the entry added by the outermost one (default `1`, `0` ignores the header)
- `TRUST_CF_CONNECTING_IP` — set `true` only when all traffic arrives through Cloudflare (default `false`)
- `RPC_MAX_BODY_BYTES` — max `/rpc` request body (default `131072`)
- `PAYMASTER_POLICY_REFRESH_MS` — how often the API re-reads `ServoPaymaster`'s on-chain policy over `TAIKO_RPC_URL` (default `30000`)
- `PAYMASTER_EXCHANGE_RATE_HEADROOM_ALERT_BPS` — `/health` degrades when the signed exchange rate is less than this far above `minExchangeRate` (default `2000`, 20%)

For live `eth_sendUserOperation` support, the bundler also needs:

- `BUNDLER_SUBMITTER_PRIVATE_KEY` — funded Taiko EOA used to submit `handleOps`. It must be on `ServoPaymaster`'s bundler allowlist (`updateBundlerAllowlist`); `/health` reports `degraded` and submission pauses (ops stay pending) if it is not
- `BUNDLER_ALLOWED_PAYMASTERS` — comma-separated paymasters the bundler will submit for (falls back to `PAYMASTER_ADDRESS`); required when the submitter key is set

Optional bundler tuning:

- `BUNDLER_CHAIN_ID` — target chain id for bundler hashing + viem chain context (default `167000`)
- `BUNDLER_CHAIN_RPC_URL` — Taiko RPC used for `eth_estimateGas`, EntryPoint `simulateValidation`, and `handleOps` submission (defaults to `TAIKO_RPC_URL`, then `TAIKO_MAINNET_RPC_URL`, then public Taiko RPC)
- `BUNDLER_BENEFICIARY_ADDRESS` — alternate fee recipient; defaults to the submitter address
- `BUNDLER_CALL_GAS_BUFFER_PERCENT` — extra percent buffer added on top of simulated `callGasLimit`, default `15`
- `BUNDLER_BUNDLE_POLL_INTERVAL_MS` — submission loop interval
- `BUNDLER_MAX_OPERATIONS_PER_BUNDLE` — max claimed UserOps per bundle, default `1`
- `BUNDLER_MAX_INFLIGHT_TRANSACTIONS` — max unconfirmed submitter txs, default `1`
- `BUNDLER_TX_TIMEOUT_MS` — how long to keep tracking an unconfirmed tx before releasing its UserOps back to pending
- `BUNDLER_MAX_FINALIZED_OPERATIONS` — max retained finalized UserOps, default `10000`
- `BUNDLER_MIN_PRIORITY_FEE_PER_GAS` — admission floor on `maxPriorityFeePerGas` (and added to the base-fee floor), default `1000000` (0.001 gwei, the submitter's own tip)
- `BUNDLER_MAX_CALL_GAS_LIMIT` / `BUNDLER_MAX_VERIFICATION_GAS_LIMIT` / `BUNDLER_MAX_PRE_VERIFICATION_GAS` — admission gas caps (same defaults as the API)
- `BUNDLER_CIRCUIT_MAX_UNPAID_OPS` / `BUNDLER_CIRCUIT_MAX_UNPAID_GAS_COST_WEI` / `BUNDLER_CIRCUIT_WINDOW_MS` / `BUNDLER_CIRCUIT_COOLDOWN_MS` — circuit breaker on included-but-unpaid ops (defaults `3` / `2000000000000000` / `600000` / `1800000`); state is persisted in the bundler's SQLite database and survives restarts

Contract deployment env vars/scripts:

- `DEPLOYER_PRIVATE_KEY` — required by `forge script` deployments
- `ENTRYPOINT_ADDRESS` — EntryPoint used by paymaster/factory deploy scripts

## Tech Stack

- **Runtime**: Node.js 22, TypeScript (strict), ES2022 target
- **HTTP**: Hono
- **Ethereum**: viem
- **DB**: SQLite (better-sqlite3, WAL mode) at `./data/servo.db`
- **Contracts**: Solidity 0.8.24 + Foundry
- **Package manager**: pnpm 10.32.1 (workspaces)
- **Tests**: Vitest (TS), Forge (Solidity)
- **CI**: GitHub Actions — lint, format, build, test (TS + Solidity)
- **Release**: semver tag push (`vX.Y.Z`) deploys Railway services, runs live smoke tests, then publishes the GitHub Release from `CHANGELOG.md` (web deploy currently commented out)

## Releases & Deployment

Servo uses a tag-driven release workflow at `.github/workflows/release.yml`.

Release contract:

- Update `package.json`, `packages/api/src/openapi.ts`, and `docs/api-openapi.yaml` to the release version.
- Add a non-empty `## [vX.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md`.
- Push the release tag with `git push origin main --follow-tags`.

Workflow behavior:

- Re-runs lint, format, TypeScript tests, and Solidity tests.
- Deploys the bundler with `railway.bundler.json`, then the API with `railway.api.json`.
- Waits for API `/health`, then smoke tests `/status`, `/rpc`, and `pm_getPaymasterData`.
- Creates or updates the GitHub Release from the matching `CHANGELOG.md` section.
- Vercel web deploy is currently commented out (pending token refresh).
- Opts GitHub JavaScript actions into Node 24 and uses the current official action majors so release runs stay ahead of the June 2026 runner default.

Required GitHub Actions variables:

- `RAILWAY_PROJECT_ID`
- `RAILWAY_ENVIRONMENT_ID`
- `RAILWAY_API_SERVICE_ID`
- `RAILWAY_BUNDLER_SERVICE_ID`
- `RAILWAY_API_BASE_URL`

Required GitHub Actions secrets:

- `RAILWAY_API_TOKEN`

Railway config: `railway.api.json` and `railway.bundler.json` are the in-repo service manifests. The CI workflow copies the appropriate one to `railway.json` before each `railway up` invocation.

## Conventions

- **Formatting**: Biome or project formatter — always run `pnpm format:write` before committing
- **Lint**: `pnpm lint` must pass. CI checks both lint and format
- **Web linting**: the monorepo root `eslint.config.mjs` applies `@next/eslint-plugin-next` to `packages/web`; run it through `pnpm --filter @agent-paymaster/web lint`
- **Tests**: co-located with source (`*.test.ts`). Every new module needs tests
- **Imports**: use workspace aliases (`@agent-paymaster/shared`, etc.)
- **Logging**: structured JSON with `requestId`, `method`, `path`, `status`, `duration`
- **Paymaster data**: always use `packPaymasterAndData()` / `normalizePaymasterAndData()` for the outer envelope and `encodeServoErc20PaymasterConfig()` / `computeServoPaymasterSigningHash()` for the inner Pimlico ERC-20 mode bytes — never hand-encode

## Common Pitfalls

- **Build order matters**: `shared` must build before `api` or `bundler`. The root `pnpm build` and `pnpm test` commands handle this, but if you run package scripts directly on a fresh clone, build dependencies first.
- **Submodules**: contract tests fail without submodules. Use `git submodule update --init --recursive` if you didn't clone with `--recurse-submodules`.
- **SQLite WAL**: the bundler and API share a SQLite volume. Don't delete `./data/` while services are running.
- **Bundler read-only mode**: if `BUNDLER_SUBMITTER_PRIVATE_KEY` is unset, the bundler rejects `eth_sendUserOperation` instead of accepting UserOps it cannot submit.
- **Quote TTL**: quotes expire (default 90s). Tests that hold quotes too long will fail on-chain.
- **Bundler allowlist**: quotes use `allowAllBundlers = false`. A new or rotated submitter EOA must be added with `ServoPaymaster.updateBundlerAllowlist([eoa], true)` (admin or manager) _before_ it starts submitting, or every op fails with `BundlerNotAllowed`.
- **Stub data is not submittable**: `pm_getPaymasterStubData` signs with a non-signer key by design. Always submit `pm_getPaymasterData` output.
- **`eth_simulateV1` required**: the bundler's chain RPC must support `eth_simulateV1` (Taiko public RPC and anvil do); without it the submitter holds every op.
- **Gas guidance required**: the API refuses to quote while `eth_feeHistory` guidance is unavailable, instead of loosening the fee cap.
- **Packed format**: ERC-4337 v0.7 uses packed UserOp format. Don't confuse with v0.6 struct layout.
- **Docker**: two separate Dockerfiles — `Dockerfile` (API) and `Dockerfile.bundler`. Both expose `/health`.

## Config Defaults Worth Knowing

| Var                                          | Default | What                                      |
| -------------------------------------------- | ------- | ----------------------------------------- |
| `PAYMASTER_SURCHARGE_BPS`                    | 500     | 5% surcharge on gas cost                  |
| `PAYMASTER_QUOTE_TTL_SECONDS`                | 90      | Quote validity window                     |
| `RATE_LIMIT_MAX_REQUESTS`                    | 60      | Requests per window per sender            |
| `RATE_LIMIT_WINDOW_MS`                       | 60000   | Rate limit window (1 min)                 |
| `REQUEST_TIMEOUT_MS`                         | 2500    | Upstream request timeout                  |
| `BUNDLER_CHAIN_ID`                           | 167000  | Bundler chain id + viem chain context     |
| `BUNDLER_CALL_GAS_BUFFER_PERCENT`            | 15      | Extra buffer on simulated `callGasLimit`  |
| `BUNDLER_MAX_OPERATIONS_PER_BUNDLE`          | 1       | Safe default bundle size                  |
| `BUNDLER_MAX_INFLIGHT_TRANSACTIONS`          | 1       | Max submitter txs awaiting confirmation   |
| `BUNDLER_BUNDLE_POLL_INTERVAL_MS`            | 5000    | Submission loop cadence                   |
| `BUNDLER_TX_TIMEOUT_MS`                      | 180000  | Release stale unconfirmed txs after 3 min |
| `BUNDLER_MAX_FINALIZED_OPERATIONS`           | 10000   | Retained finalized UserOps (memory + DB)  |
| `PAYMASTER_MAX_FEE_PER_GAS_WEI`              | 1e9     | Hard ceiling on signed `maxFeePerGas`     |
| `PAYMASTER_MAX_FEE_GUIDANCE_MULTIPLIER`      | 10      | Max fee vs. `suggestedMaxFeePerGas`       |
| `TRUSTED_PROXY_HOPS`                         | 1       | Proxies appending to `X-Forwarded-For`    |
| `RPC_MAX_BODY_BYTES`                         | 131072  | Max `/rpc` body size                      |
| `PAYMASTER_POLICY_REFRESH_MS`                | 30000   | On-chain policy re-read interval          |
| `PAYMASTER_EXCHANGE_RATE_HEADROOM_ALERT_BPS` | 2000    | `/health` alert: headroom over min rate   |

## Networks

| Name                    | Chain ID | Status           |
| ----------------------- | -------- | ---------------- |
| Taiko Alethia (mainnet) | 167000   | Production       |
| Taiko Hoodi             | 167013   | Not yet deployed |
