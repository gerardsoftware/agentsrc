export interface Window {
  id?: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}

export interface Credit {
  id: string;
  count: number;
  label: string;
  expiresAt: string | null;
  expiry: "dated" | "never" | "unknown";
  canClaim: boolean;
  restores?: Array<string>;
}

export interface Snapshot {
  provider: string;
  displayName?: string;
  account: { name: string | null; id: string | null };
  plan: string | null;
  limited: boolean;
  windows: Array<Window>;
  resets: {
    supported?: boolean;
    available: number | null;
    credits: Array<Credit>;
    note: string | null;
  };
}

export interface ResetClaim {
  creditId: string;
  requestId: string;
}

export interface UsageAccount {
  read: () => Promise<Snapshot>;
  claimReset?: (claim: ResetClaim) => Promise<{ outcome: string; success: boolean }>;
}

export interface UsageSource {
  supportsResets?: boolean;
  provider: string;
  /** Other names that select this source in `arc usage`, such as a CLI's command name. */
  aliases?: Array<string>;
  connect: () => Promise<UsageAccount | null>;
}
