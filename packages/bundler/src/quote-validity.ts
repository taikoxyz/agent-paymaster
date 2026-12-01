import type { HexString } from "@agent-paymaster/shared";

/** Failure reason for a held op whose quote expired before Servo could submit it. Not penalized. */
export const EXPIRED_WHILE_HELD_REASON = "expired_while_held";

/** Pimlico SingletonPaymasterV7 modes (high 7 bits of the byte after the outer gas envelope). */
const VERIFYING_MODE = 0;
const ERC20_MODE = 1;

/** paymaster (20) + paymasterVerificationGasLimit (16) + paymasterPostOpGasLimit (16). */
const MODE_BYTE_OFFSET = 52;
const VALID_UNTIL_BYTES = 6;

const readBytes = (hex: string, offset: number, length: number): string | null => {
  const start = offset * 2;
  const end = start + length * 2;
  return hex.length >= end ? hex.slice(start, end) : null;
};

/**
 * Decodes the `validUntil` (unix seconds) of a Servo/Pimlico quote from `paymasterAndData`. Returns null
 * when the data is missing or not a recognised Pimlico mode. Zero means "no expiry" on-chain.
 */
export const getPaymasterValidUntil = (paymasterAndData: HexString | undefined): number | null => {
  if (paymasterAndData === undefined || !/^0x[0-9a-fA-F]*$/u.test(paymasterAndData)) {
    return null;
  }

  const hex = paymasterAndData.slice(2);
  const modeByte = readBytes(hex, MODE_BYTE_OFFSET, 1);
  if (modeByte === null) {
    return null;
  }

  const mode = Number.parseInt(modeByte, 16) >> 1;
  // ERC-20 mode carries a flags byte before validUntil; verifying mode does not.
  const validUntilOffset =
    mode === ERC20_MODE
      ? MODE_BYTE_OFFSET + 2
      : mode === VERIFYING_MODE
        ? MODE_BYTE_OFFSET + 1
        : null;
  if (validUntilOffset === null) {
    return null;
  }

  const validUntil = readBytes(hex, validUntilOffset, VALID_UNTIL_BYTES);
  return validUntil === null ? null : Number.parseInt(validUntil, 16);
};

/** True when the quote can no longer validate: EntryPoint rejects once block.timestamp > validUntil. */
export const isQuoteExpired = (paymasterAndData: HexString | undefined, nowMs: number): boolean => {
  const validUntil = getPaymasterValidUntil(paymasterAndData);
  return validUntil !== null && validUntil !== 0 && validUntil * 1000 <= nowMs;
};
