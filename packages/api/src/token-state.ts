import { DEFAULT_TAIKO_RPC_URL } from "@agent-paymaster/shared";
import { createPublicClient, http, parseAbi, type PublicClient } from "viem";

export interface TokenState {
  balance: bigint;
  allowance: bigint;
}

/**
 * Reads the sender's token balance and its allowance to the paymaster. Used before signing a final
 * quote to refuse senders that cannot pay at quote time (a point-in-time check, not a guarantee).
 */
export interface TokenStateReader {
  getTokenState(token: string, owner: string, spender: string): Promise<TokenState>;
}

const ERC20_STATE_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

interface RpcTokenStateReaderConfig {
  rpcUrl?: string;
  timeoutMs?: number;
}

export class RpcTokenStateReader implements TokenStateReader {
  private readonly client: PublicClient;

  constructor(config: RpcTokenStateReaderConfig = {}) {
    this.client = createPublicClient({
      transport: http(config.rpcUrl ?? DEFAULT_TAIKO_RPC_URL, {
        timeout: config.timeoutMs ?? 2_000,
      }),
    });
  }

  async getTokenState(token: string, owner: string, spender: string): Promise<TokenState> {
    const address = token as `0x${string}`;
    const [balance, allowance] = await Promise.all([
      this.client.readContract({
        address,
        abi: ERC20_STATE_ABI,
        functionName: "balanceOf",
        args: [owner as `0x${string}`],
      }),
      this.client.readContract({
        address,
        abi: ERC20_STATE_ABI,
        functionName: "allowance",
        args: [owner as `0x${string}`, spender as `0x${string}`],
      }),
    ]);

    return { balance, allowance };
  }
}
