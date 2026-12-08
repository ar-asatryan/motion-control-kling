import { useEffect, useRef, useState } from 'react';
import type { CreditLimit, CreditLine, ProviderCredits } from '@vmc/core';
import { timeAgo } from '../format';
import { store, useAppStore } from '../state/AppStore';
import { Icon } from './ui';

const NAMES: Record<ProviderCredits['provider'], string> = { kling: 'Kling', meshy: 'Meshy', openai: 'OpenAI' };

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

type Tone = 'ok' | 'low' | 'empty' | 'off';

/** Spend-only providers (OpenAI): amounts are dollars spent, the balance is unknown. */
function isDollars(p: ProviderCredits): boolean {
  return p.unit === 'USD';
}

/** "$0.04", or "$0.0031" under a cent. Mirrors formatUsd in core. */
function usd(amount: number): string {
  return `$${amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2)}`;
}

function toneOf(p: ProviderCredits): Tone {
  if (isDollars(p)) return p.state === 'ok' ? 'ok' : 'off';
  if (p.state !== 'ok' || p.remaining === null) return 'off';
  if (p.remaining <= 0) return 'empty';
  return p.remaining < p.lowThreshold ? 'low' : 'ok';
}

/** Share of the counted packs still left, 0–100; undefined when the provider has no cap. */
function percentLeft(p: ProviderCredits): number | undefined {
  if (p.remaining === null || !p.total) return undefined;
  return Math.max(0, Math.min(100, (p.remaining / p.total) * 100));
}

/**
 * Top-right balance meter: remaining Kling units (out of the pack size) and
 * Meshy credits at a glance, with a details popover (packs, expiry, what the
 * balance still buys, parallel-task limits, spending).
 */
export function CreditsMeter() {
  const credits = useAppStore((s) => s.credits);
  const loading = useAppStore((s) => s.creditsLoading);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const providers = credits ? [credits.kling, credits.meshy, credits.openai].filter((p): p is ProviderCredits => Boolean(p)) : [];

  return (
    <div className="credits" ref={root}>
      <button
        type="button"
        className={`credits__pill ${open ? 'is-open' : ''}`}
        onClick={() => {
          setOpen((v) => !v);
          if (!open) void store.refreshCredits();
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={providers.map(pillTitle).join('\n') || 'Provider credits'}
      >
        {!credits && <span className="credits__chip muted">{loading ? 'Loading credits…' : 'Credits'}</span>}
        {providers.map((p) => {
          const pct = percentLeft(p);
          return (
            <span key={p.provider} className={`credits__chip credits__chip--${toneOf(p)}`}>
              <span className="credits__dot" />
              <span className="credits__name">{NAMES[p.provider]}</span>
              <strong>{isDollars(p) ? (p.state === 'ok' ? usd(p.spent.last30Days ?? p.spent.session) : '—') : p.remaining === null ? '—' : number.format(p.remaining)}</strong>
              {p.total !== null && p.remaining !== null && <span className="credits__of">/ {compact.format(p.total)}</span>}
              {pct !== undefined && (
                <span className="credits__gauge" aria-hidden>
                  <span style={{ width: `${pct}%` }} />
                </span>
              )}
            </span>
          );
        })}
      </button>

      {open && (
        <div className="credits__panel" role="dialog" aria-label="Provider credits">
          <div className="credits__head">
            <strong>Credits &amp; limits</strong>
            <button type="button" className="btn btn--ghost btn--sm" disabled={loading} onClick={() => void store.refreshCredits(true)}>
              <span className={loading ? 'spin' : ''}>{Icon.retry}</span>
              {loading ? 'Checking…' : 'Refresh'}
            </button>
          </div>
          {providers.map((p) => (
            <ProviderSection key={p.provider} credits={p} />
          ))}
          <p className="credits__foot muted">
            {credits ? `Checked ${timeAgo(credits.checkedAt)}` : 'Not checked yet'} · updates after each job and GPT prompt
          </p>
        </div>
      )}
    </div>
  );
}

function pillTitle(p: ProviderCredits): string {
  if (isDollars(p)) {
    if (p.state !== 'ok') return `${NAMES[p.provider]}: ${p.message ?? 'unavailable'}`;
    return `${NAMES[p.provider]}: ${usd(p.spent.last30Days ?? 0)} spent in 30 days (${usd(p.spent.today ?? 0)} today)`;
  }
  if (p.remaining === null) return `${NAMES[p.provider]}: ${p.message ?? 'unavailable'}`;
  const of = p.total !== null ? ` of ${number.format(p.total)}` : '';
  return `${NAMES[p.provider]}: ${number.format(p.remaining)}${of} ${p.unit} left`;
}

function ProviderSection({ credits: p }: { credits: ProviderCredits }) {
  const tone = toneOf(p);
  const pct = percentLeft(p);
  return (
    <section className="credits__provider">
      <div className="credits__row">
        <span className={`credits__chip credits__chip--${tone}`}>
          <span className="credits__dot" />
          <span className="credits__name">{NAMES[p.provider]}</span>
        </span>
        {isDollars(p) ? (
          <span className="credits__total">
            {p.state === 'ok' ? usd(p.spent.last30Days ?? p.spent.session) : '—'} <small className="muted">spent · 30 days</small>
          </span>
        ) : (
        <span className="credits__total">
          {p.remaining === null ? '—' : number.format(p.remaining)}
          {p.total !== null && <span className="muted credits__total-of"> / {number.format(p.total)}</span>} <small className="muted">{p.unit}</small>
        </span>
        )}
      </div>
      {pct !== undefined && (
        <div className="credits__bar credits__bar--lg" title={`${Math.round(pct)}% left`}>
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      {p.message && <p className={`credits__msg ${p.state === 'error' ? 'credits__msg--bad' : 'muted'}`}>{p.message}</p>}
      {tone === 'empty' && <p className="credits__msg credits__msg--bad">Out of {p.unit} — top up your {NAMES[p.provider]} account to keep generating.</p>}
      {tone === 'low' && <p className="credits__msg credits__msg--warn">Running low — only a few jobs left.</p>}

      {p.limits.length > 0 && (
        <dl className="credits__limits">
          {p.limits.map((l) => (
            <LimitRow key={l.label} limit={l} />
          ))}
        </dl>
      )}

      {p.lines.length > 0 && (
        <details className="credits__packs" open={p.provider === 'kling' ? undefined : true}>
          <summary className="muted">{p.provider === 'kling' ? `Resource packs (${p.lines.length})` : 'Breakdown'}</summary>
          {p.lines.map((line, i) => (
            <CreditLineRow key={i} line={line} />
          ))}
        </details>
      )}

      <SpendRow credits={p} />
    </section>
  );
}

function LimitRow({ limit }: { limit: CreditLimit }) {
  return (
    <div className={`credits__limit ${limit.blocking ? 'is-blocking' : ''}`} title={limit.hint}>
      <dt className="muted">{limit.label}</dt>
      <dd>
        {limit.value}
        {limit.hint && <small className="muted">{limit.hint}</small>}
      </dd>
    </div>
  );
}

function SpendRow({ credits: p }: { credits: ProviderCredits }) {
  const fmt = isDollars(p) ? usd : (n: number) => number.format(n);
  const parts = [
    p.spent.session > 0 || p.spent.today === undefined ? `${fmt(p.spent.session)} this session` : undefined,
    p.spent.today !== undefined ? `${fmt(p.spent.today)} today` : undefined,
    p.spent.last30Days !== undefined ? `${fmt(p.spent.last30Days)} in 30 days` : undefined,
  ].filter(Boolean);
  if (!parts.length || p.state !== 'ok') return null;
  return (
    <p className="credits__msg muted">
      Spent: <strong>{parts.join(' · ')}</strong>
    </p>
  );
}

function CreditLineRow({ line }: { line: CreditLine }) {
  const pct = line.total ? Math.max(0, Math.min(100, (line.remaining / line.total) * 100)) : undefined;
  const until = line.until ? `${line.untilKind === 'resets' ? 'Resets' : 'Expires'} ${date.format(line.until)}` : undefined;
  const meta = [line.note, until].filter(Boolean).join(' · ');
  return (
    <div className={`credits__line ${line.counted ? '' : 'is-uncounted'}`}>
      <div className="credits__row">
        <span className="credits__label" title={line.label}>{line.label}</span>
        <span className="credits__qty">
          {number.format(line.remaining)}
          {line.total !== undefined && <span className="muted"> / {number.format(line.total)}</span>}
        </span>
      </div>
      {pct !== undefined && (
        <div className="credits__bar">
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      {meta && <div className="credits__meta muted">{meta}</div>}
    </div>
  );
}
