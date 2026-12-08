import { useEffect, useRef, useState } from 'react';
import type { PromptKind, PromptWriteResult } from '@vmc/core';
import { api } from '../api/ApiClient';
import { store, useAppStore } from '../state/AppStore';
import './GptWriter.css';

type Context = Record<string, string | number | boolean | string[] | undefined>;

/**
 * "✨ Write with GPT" under a prompt box: sends the box's text (or `idea`) as
 * a rough idea and puts the written prompt in its place, with Undo.
 */
export function GptWriter({
  kind,
  value,
  onApply,
  idea,
  context,
  maxLength,
  onName,
}: {
  kind: PromptKind;
  /** The prompt box's current text. */
  value: string;
  /** Puts text into the box; `undo` is true when restoring what was there before. */
  onApply: (text: string, undo: boolean) => void;
  /** What to send as the idea when it isn't the box's text (defaults to `value`). */
  idea?: string;
  /** Choices around the box the prompt should agree with. */
  context?: Context;
  maxLength?: number;
  /** Receives a suggested title (characters, locations). */
  onName?: (name: string) => void;
}) {
  const keySet = useAppStore((s) => s.settings?.openai?.apiKey.isSet ?? false);
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<{ before: string; after: string }>();
  const [note, setNote] = useState<{ text: string; bad?: boolean }>();
  const inflight = useRef<AbortController>(null);

  useEffect(() => () => inflight.current?.abort(), []);

  const text = (idea ?? value).trim();
  const canUndo = undo !== undefined && value === undo.after;

  const write = async () => {
    if (text.length < 2) {
      setNote({ text: 'Write a rough idea in the box first, in any language. GPT turns it into a full prompt.', bad: true });
      return;
    }
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    setBusy(true);
    setNote(undefined);
    try {
      const cleaned = Object.fromEntries(Object.entries(context ?? {}).filter(([, v]) => v !== undefined && v !== '')) as Record<string, string | number | boolean | string[]>;
      const result: PromptWriteResult = await api.writePrompt({ kind, idea: text, maxLength, context: cleaned }, controller.signal);
      setUndo({ before: value, after: result.prompt });
      onApply(result.prompt, false);
      if (result.name) onName?.(result.name);
      setNote({ text: result.notes || `Written by ${result.model}.` });
    } catch (error) {
      if (controller.signal.aborted) return;
      setNote({ text: (error as Error).message, bad: true });
    } finally {
      if (inflight.current === controller) {
        inflight.current = null;
        setBusy(false);
      }
      // The server pushes the new OpenAI spend; this covers a dropped event stream.
      void store.refreshCredits();
    }
  };

  return (
    <div className="gpt-writer">
      <button
        type="button"
        className="btn btn--sm gpt-writer__go"
        disabled={busy || !keySet}
        onClick={() => void write()}
        title={keySet ? 'Turn your rough idea into a detailed prompt for this generator' : 'Add an OpenAI API key in Settings to use GPT'}
      >
        <span className="gpt-writer__spark" aria-hidden>✨</span>
        {busy ? 'Writing…' : 'Write with GPT'}
      </button>
      {busy && (
        <button type="button" className="btn btn--sm btn--ghost" onClick={() => inflight.current?.abort()}>
          Stop
        </button>
      )}
      {canUndo && !busy && (
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={() => {
            onApply(undo.before, true);
            setUndo(undefined);
            setNote(undefined);
          }}
        >
          Undo
        </button>
      )}
      {!keySet ? (
        <span className="gpt-writer__note">
          Add an OpenAI key in <a href="#/settings">Settings</a> to write prompts with GPT.
        </span>
      ) : (
        note && <span className={`gpt-writer__note ${note.bad ? 'gpt-writer__note--bad' : ''}`}>{note.text}</span>
      )}
    </div>
  );
}
