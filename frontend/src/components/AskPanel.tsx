import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { friendlyError, validateQuestion } from '../lib/validation';

interface Props {
  matchId: string;
}

const SUGGESTIONS = [
  'Who is the top scorer?',
  'What is the current score?',
  'Who took the most wickets?',
  'What is the run rate?',
];

/** "Ask the match" — grounded Q&A over stored data only. */
export function AskPanel({ matchId }: Props) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function ask(value: string) {
    const validation = validateQuestion(value);
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setAnswer(null);
    setBusy(true);
    try {
      const result = await api.ask(matchId, value.trim());
      setAnswer(result.answer);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void ask(question);
  }

  return (
    <section className="rounded-2xl border border-white/10 bg-pitch-900 p-4" aria-labelledby="ask-heading">
      <h2 id="ask-heading" className="text-sm font-bold tracking-wide uppercase text-flame-400">
        Ask the match
      </h2>
      <p className="mt-1 text-xs text-white/50">
        Answers come from this match’s stored data only — no made-up numbers.
      </p>

      <form onSubmit={onSubmit} className="mt-3">
        <label htmlFor="ask-input" className="sr-only">
          Your question about the match
        </label>
        <div className="flex gap-2">
          <input
            id="ask-input"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            maxLength={500}
            placeholder="e.g. Who is the top scorer?"
            autoComplete="off"
            className="tab-focus min-w-0 flex-1 rounded-lg border border-white/15 bg-pitch-800 px-3 py-2.5 text-sm text-white placeholder-white/40 focus:border-flame-400"
          />
          <button
            type="submit"
            disabled={busy}
            className="tab-focus rounded-lg bg-flame-500 px-4 py-2.5 text-sm font-bold text-pitch-950 disabled:opacity-50"
          >
            {busy ? '…' : 'Ask'}
          </button>
        </div>
      </form>

      <div className="mt-3 flex flex-wrap gap-2">
        {SUGGESTIONS.map((suggestion) => (
          <button
            key={suggestion}
            type="button"
            onClick={() => {
              setQuestion(suggestion);
              void ask(suggestion);
            }}
            disabled={busy}
            className="tab-focus rounded-full border border-white/15 px-3 py-1.5 text-xs text-white/70 hover:border-flame-400 hover:text-white disabled:opacity-50"
          >
            {suggestion}
          </button>
        ))}
      </div>

      {error && (
        <p className="mt-3 rounded-lg bg-red-500/15 px-3 py-2 text-sm text-red-300" role="alert">
          {error}
        </p>
      )}
      {answer && (
        <div className="mt-3 rounded-xl border border-flame-500/30 bg-flame-500/10 p-3" role="status">
          <p className="text-sm leading-relaxed text-white/90">{answer}</p>
        </div>
      )}
    </section>
  );
}
