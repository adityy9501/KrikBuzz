import { useRef, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { friendlyError, validateQuestion } from '../lib/validation';

interface Props {
  matchId: string;
}

// Minimal SpeechRecognition typings (not in lib.dom yet).
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> > }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

function getSpeechRecognition(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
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
  const [answerSource, setAnswerSource] = useState<'llm' | 'template' | 'refusal' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  async function ask(value: string) {
    const validation = validateQuestion(value);
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setAnswer(null);
    setAnswerSource(null);
    setBusy(true);
    try {
      const result = await api.ask(matchId, value.trim());
      setAnswer(result.answer);
      setAnswerSource(result.source ?? null);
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

  const SpeechRecognition = typeof window === 'undefined' ? null : getSpeechRecognition();

  function toggleVoice() {
    if (!SpeechRecognition) return;
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const recognition = new SpeechRecognition();
    recognitionRef.current = recognition;
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript?.trim();
      if (transcript) {
        setQuestion(transcript);
        void ask(transcript);
      }
    };
    recognition.onerror = (event) => {
      setListening(false);
      setError(
        event.error === 'not-allowed'
          ? 'Microphone permission was denied.'
          : event.error === 'no-speech'
            ? 'Didn’t catch that — try again.'
            : 'Voice input failed — type instead.',
      );
    };
    recognition.onend = () => setListening(false);
    setListening(true);
    setError(null);
    recognition.start();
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
          {SpeechRecognition && (
            <button
              type="button"
              onClick={toggleVoice}
              aria-pressed={listening}
              aria-label={listening ? 'Stop voice input' : 'Ask with your voice'}
              title={listening ? 'Stop listening' : 'Ask with your voice'}
              className={`tab-focus rounded-lg border px-3 py-2.5 text-sm ${
                listening
                  ? 'border-flame-500 bg-flame-500/20 text-flame-400 animate-pulse'
                  : 'border-white/15 text-white/70 hover:border-white/40'
              }`}
            >
              <span aria-hidden="true">🎤</span>
            </button>
          )}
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
          {answerSource === 'llm' && (
            <p
              className="mt-1.5 inline-block rounded bg-flame-500/20 px-1.5 py-0.5 text-[10px] font-bold text-flame-300 uppercase"
              title="Generated by the match AI from stored match facts"
            >
              AI · grounded
            </p>
          )}
          {answerSource === 'template' && (
            <p
              className="mt-1.5 inline-block rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-white/45 uppercase"
              title="Rule-based fallback (AI unavailable)"
            >
              fallback
            </p>
          )}
        </div>
      )}
    </section>
  );
}
