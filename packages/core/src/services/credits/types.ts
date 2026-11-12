export type CreditProvider = 'kling' | 'meshy';

export interface CreditLine {
  label: string;
  remaining: number;
  total?: number;
  /** Epoch ms: pack expiry (Kling) or monthly reset (Meshy). */
  until?: number;
  /** Whether `until` is an expiry or a reset. */
  untilKind?: 'expires' | 'resets';
  /** Whether this line counts toward `remaining` (e.g. Kling 4.0-only packs do not). */
  counted: boolean;
  note?: string;
}

/** A cap or allowance worth knowing before starting work (parallel tasks, what the balance buys…). */
export interface CreditLimit {
  label: string;
  value: string;
  hint?: string;
  /** The limit currently blocks a feature (e.g. no image pack). */
  blocking?: boolean;
}

export interface CreditSpend {
  /** Since the app started. */
  session: number;
  /** Since local midnight; only when the provider reports per-charge history. */
  today?: number;
  /** Charges in the last 30 days, when known. */
  last30Days?: number;
}

export interface ProviderCredits {
  provider: CreditProvider;
  state: 'ok' | 'unconfigured' | 'error';
  /** Balance usable by this app; null unless state is `ok`. */
  remaining: number | null;
  /** Combined size of the counted packs/allowances; null when the provider reports no cap. */
  total: number | null;
  unit: 'units' | 'credits';
  /** Below this the UI warns: roughly a few jobs' worth. */
  lowThreshold: number;
  spent: CreditSpend;
  lines: CreditLine[];
  limits: CreditLimit[];
  message?: string;
}

export interface CreditsSnapshot {
  kling: ProviderCredits;
  meshy: ProviderCredits;
  checkedAt: number;
}

/** Reads one provider's balance. Implementations may throw; the service turns failures into an `error` state. */
export interface CreditSource {
  readonly provider: CreditProvider;
  readonly unit: ProviderCredits['unit'];
  readonly lowThreshold: number;
  readonly isConfigured: boolean;
  readonly missingKeyMessage: string;
  read(signal: AbortSignal): Promise<Omit<ProviderCredits, 'provider' | 'state' | 'unit' | 'lowThreshold' | 'message'>>;
}
