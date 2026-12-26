import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useMyPredictions } from '../lib/useLiveMatch';
import { friendlyError } from '../lib/validation';
import type { PredictionWindow } from '../lib/types';

const BUCKETS: Array<{ value: '0-5' | '6-10' | '11+'; label: string; hint: string }> = [
  { value: '0-5', label: '0 – 5', hint: 'Quiet over' },
  { value: '6-10', label: '6 – 10', hint: 'Solid over' },
  { value: '11+', label: '11+', hint: 'Explosive over' },
];

interface Props {
  matchId: string;
  window: PredictionWindow | null;
  onRequireAuth?: () => void;
}

export function PredictionPanel({ matchId, window: predictionWindow, onRequireAuth }: Props) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data } = useMyPredictions(matchId, Boolean(user));
  const [selected, setSelected] = useState<'0-5' | '6-10' | '11+' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const mutation = useMutation({
    mutationFn: (bucket: '0-5' | '6-10' | '11+') => {
      if (!predictionWindow) throw new Error('No open over to predict');
      return api.predict(matchId, {
        innings: predictionWindow.innings,
        over: predictionWindow.over,
        bucket,
      });
    },
    onSuccess: (_data, bucket) => {
      setMessage({ kind: 'ok', text: `Locked in: ${bucket} runs for over ${predictionWindow?.over ?? ''}` });
      setSelected(null);
      void queryClient.invalidateQueries({ queryKey: ['myPredictions', matchId] });
    },
    onError: (error) => {
      setMessage({ kind: 'error', text: friendlyError(error) });
      // The window may have moved (over started) — refresh it.
      void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
    },
  });

  const myPrediction = data?.predictions.find(
    (p) =>
      predictionWindow &&
      p.innings === predictionWindow.innings &&
      p.over === predictionWindow.over &&
      p.points === null,
  );

  return (
    <section className="rounded-2xl border border-white/10 bg-pitch-900 p-4" aria-labelledby="predict-heading">
      <div className="flex items-center justify-between">
        <h2 id="predict-heading" className="text-sm font-bold tracking-wide uppercase text-gold-400">
          Predict the over
        </h2>
        {predictionWindow && (
          <span className="text-xs text-white/60">
            Inns {predictionWindow.innings} · Over {predictionWindow.over + 1}
          </span>
        )}
      </div>

      {!predictionWindow && (
        <p className="mt-3 text-sm text-white/50">No over is open for prediction right now.</p>
      )}

      {predictionWindow && !user && (
        <div className="mt-3 rounded-xl border border-gold-400/25 bg-gold-400/10 p-3">
          <p className="text-sm leading-relaxed text-white/75">
            Log in to lock your pick for this over and earn points on the leaderboard.
          </p>
          <button
            type="button"
            onClick={() => onRequireAuth?.()}
            className="tab-focus mt-2.5 w-full rounded-lg bg-gold-400 py-2.5 text-sm font-bold text-pitch-950 transition hover:brightness-105"
          >
            Log in to predict
          </button>
        </div>
      )}

      {predictionWindow && user && myPrediction && (
        <p className="mt-3 rounded-lg bg-gold-400/15 px-3 py-2.5 text-sm text-gold-400">
          Your pick: <strong>{myPrediction.bucket}</strong> — locked while this over runs.
        </p>
      )}

      {predictionWindow && user && !myPrediction && (
        <>
          <div className="mt-3 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Runs bucket">
            {BUCKETS.map((bucket) => (
              <button
                key={bucket.value}
                type="button"
                role="radio"
                aria-checked={selected === bucket.value}
                disabled={mutation.isPending}
                onClick={() => setSelected(bucket.value)}
                className={`tab-focus rounded-xl border px-2 py-3 text-center transition ${
                  selected === bucket.value
                    ? 'border-gold-400 bg-gold-400/20'
                    : 'border-white/15 bg-pitch-800 hover:border-white/40'
                }`}
              >
                <span className="block text-lg font-black tabular-nums">{bucket.label}</span>
                <span className="block text-[11px] text-white/50">{bucket.hint}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={!selected || mutation.isPending}
            onClick={() => selected && mutation.mutate(selected)}
            className="tab-focus mt-3 w-full rounded-lg bg-gold-400 py-2.5 font-bold text-pitch-950 disabled:opacity-50"
          >
            {mutation.isPending ? 'Locking in…' : 'Lock my prediction'}
          </button>
        </>
      )}

      {message && (
        <p
          className={`mt-3 rounded-lg px-3 py-2 text-sm ${
            message.kind === 'ok' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'
          }`}
          role="status"
        >
          {message.text}
        </p>
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-white/40">
        10 points for the exact bucket, 3 for the next closest. One pick per fan per over — locked
        the moment the first ball is bowled.
      </p>
    </section>
  );
}
