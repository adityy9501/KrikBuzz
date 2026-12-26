import { useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  TrendingUp,
  User,
  Zap,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import {
  friendlyError,
  validateEmail,
  validateName,
  validatePassword,
} from '../lib/validation';

type Mode = 'login' | 'signup';

const HIGHLIGHTS = [
  {
    icon: Zap,
    title: 'Live ball-by-ball',
    body: 'Scores, AI commentary and wicket alerts as they happen.',
  },
  {
    icon: TrendingUp,
    title: 'Predict & compete',
    body: 'Call the over, earn points and climb the leaderboard.',
  },
  {
    icon: ShieldCheck,
    title: 'Grounded AI',
    body: 'Match commentary and Ask the Match, backed by live data.',
  },
] as const;

interface AuthFormProps {
  onDismiss?: () => void;
  reason?: string | null;
}

export function AuthForm({ onDismiss, reason }: AuthFormProps = {}) {
  const { login, signup } = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const isSignup = mode === 'signup';

  function switchMode(next: Mode) {
    if (busy || next === mode) return;
    setMode(next);
    setError(null);
    setFieldError({});
    setShowPassword(false);
  }

  function updateField(field: 'name' | 'email' | 'password', value: string) {
    if (field === 'name') setName(value);
    else if (field === 'email') setEmail(value);
    else setPassword(value);
    if (fieldError[field]) {
      setFieldError((current) => {
        const next = { ...current };
        delete next[field];
        return next;
      });
    }
    if (error) setError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    const errors: Record<string, string> = {};
    const emailError = validateEmail(email);
    if (emailError) errors.email = emailError;
    const passwordError = validatePassword(password);
    if (passwordError) errors.password = passwordError;
    if (isSignup) {
      const nameError = validateName(name);
      if (nameError) errors.name = nameError;
    }
    setFieldError(errors);
    const firstInvalid = ['name', 'email', 'password'].find((field) => errors[field]);
    if (firstInvalid) {
      document.getElementById(firstInvalid)?.focus();
      return;
    }

    setBusy(true);
    try {
      if (mode === 'login') await login(email.trim(), password);
      else await signup(email.trim(), password, name.trim());
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  const passwordHint = isSignup ? (
    <span
      className={`inline-flex items-center gap-1.5 ${
        password.length >= 8 ? 'text-emerald-300' : 'text-white/45'
      }`}
    >
      {password.length >= 8 ? (
        <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
      ) : (
        <span className="inline-block size-1.5 rounded-full bg-current" aria-hidden="true" />
      )}
      {password.length >= 8 ? 'Password length looks good' : 'Use at least 8 characters'}
    </span>
  ) : undefined;

  return (
    <main
      className="auth-backdrop relative flex min-h-full items-center justify-center overflow-hidden px-4 py-8 sm:px-6"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && onDismiss && !busy) onDismiss();
      }}
    >
      <div aria-hidden="true" className="auth-grid pointer-events-none absolute inset-0" />

      <div className="auth-card-in relative grid w-full max-w-4xl overflow-hidden rounded-3xl border border-white/10 bg-pitch-900/90 shadow-[0_30px_90px_-25px_rgba(0,0,0,0.9)] backdrop-blur-xl lg:grid-cols-[1.05fr_1fr]">
        <aside className="relative hidden flex-col justify-between overflow-hidden border-r border-white/10 bg-gradient-to-br from-pitch-800 via-pitch-900 to-pitch-950 p-8 lg:flex">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-28 -right-28 size-72 rounded-full bg-flame-500/15 blur-3xl"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -right-20 -bottom-24 size-64 rounded-full border border-white/10"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -right-8 -bottom-12 size-44 rounded-full border border-white/10"
          />

          <div className="relative">
            <div className="flex items-center gap-3">
              <BrandMark />
              <div>
                <p className="text-lg font-black tracking-tight leading-none">
                  Krikbuzz <span className="text-flame-500">Live</span>
                </p>
                <p className="mt-1 text-[11px] font-medium uppercase tracking-[0.18em] text-white/40">
                  Match centre
                </p>
              </div>
            </div>

            <h2 className="mt-10 max-w-xs text-3xl font-black tracking-tight text-balance">
              Every ball. <span className="text-flame-400">Live as it happens.</span>
            </h2>
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-white/55">
              One place for the score, the story of every over, and your call on what comes next.
            </p>
          </div>

          <ul className="relative mt-10 space-y-5">
            {HIGHLIGHTS.map(({ icon: Icon, title, body }) => (
              <li key={title} className="flex gap-3">
                <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-flame-400/20 bg-flame-500/10 text-flame-400">
                  <Icon className="size-[18px]" aria-hidden="true" />
                </span>
                <span>
                  <span className="block text-sm font-semibold text-white/90">{title}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-white/50">{body}</span>
                </span>
              </li>
            ))}
          </ul>

          <div className="relative mt-10 rounded-2xl border border-white/10 bg-pitch-950/60 p-4">
            <p className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.16em] text-emerald-300">
              <span className="relative flex size-2" aria-hidden="true">
                <span className="absolute inline-flex size-full rounded-full bg-emerald-400 opacity-70 motion-safe:animate-ping" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
              </span>
              Demo match live now
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-white/50">
              A simulated match runs around the clock — jump in and watch the next ball land.
            </p>
          </div>
        </aside>

        <section className="p-6 sm:p-8 lg:p-10" aria-labelledby="auth-heading">
          <div
            className={
              onDismiss
                ? 'mb-7 flex items-center justify-between gap-3'
                : 'mb-7 flex items-center gap-3 lg:hidden'
            }
          >
            <div className="flex items-center gap-3 lg:hidden">
              <BrandMark />
              <div>
                <p className="text-base font-black tracking-tight leading-none">
                  Krikbuzz <span className="text-flame-500">Live</span>
                </p>
                <p className="mt-1 text-[10px] font-medium uppercase tracking-[0.16em] text-white/40">
                  Match centre
                </p>
              </div>
            </div>
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                disabled={busy}
                className="tab-focus inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/70 transition hover:border-white/40 hover:text-white disabled:cursor-not-allowed disabled:opacity-50 lg:ml-auto"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Back to match
              </button>
            )}
          </div>

          <div className="mb-6">
            <h1 id="auth-heading" className="text-2xl font-black tracking-tight sm:text-[28px]">
              {isSignup ? 'Create your account' : 'Welcome back'}
            </h1>
            <p className="mt-1.5 text-sm text-white/55">
              {isSignup
                ? 'Join the match centre in a few seconds.'
                : 'Sign in to follow every ball live.'}
            </p>
            {reason && (
              <p className="mt-3 rounded-xl border border-flame-500/25 bg-flame-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-flame-100/90">
                {reason}
              </p>
            )}
          </div>

          <div
            role="tablist"
            aria-label="Choose login or sign up"
            className="mb-6 grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-pitch-950/60 p-1"
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next: Mode = isSignup ? 'login' : 'signup';
              switchMode(next);
              document.getElementById(`auth-tab-${next}`)?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              id="auth-tab-login"
              aria-selected={!isSignup}
              aria-controls="auth-panel"
              tabIndex={!isSignup ? 0 : -1}
              disabled={busy}
              onClick={() => switchMode('login')}
              className={`tab-focus rounded-lg py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                !isSignup
                  ? 'bg-flame-500 text-pitch-950 shadow-[0_6px_18px_-8px_rgba(255,107,44,0.9)]'
                  : 'text-white/60 hover:bg-white/5 hover:text-white'
              }`}
            >
              Log in
            </button>
            <button
              type="button"
              role="tab"
              id="auth-tab-signup"
              aria-selected={isSignup}
              aria-controls="auth-panel"
              tabIndex={isSignup ? 0 : -1}
              disabled={busy}
              onClick={() => switchMode('signup')}
              className={`tab-focus rounded-lg py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                isSignup
                  ? 'bg-flame-500 text-pitch-950 shadow-[0_6px_18px_-8px_rgba(255,107,44,0.9)]'
                  : 'text-white/60 hover:bg-white/5 hover:text-white'
              }`}
            >
              Sign up
            </button>
          </div>

          <form
            id="auth-panel"
            role="tabpanel"
            aria-labelledby={`auth-tab-${mode}`}
            onSubmit={onSubmit}
            noValidate
            aria-busy={busy}
          >
            <div className="space-y-4">
              {isSignup && (
                <Field
                  id="name"
                  label="Name"
                  value={name}
                  onChange={(value) => updateField('name', value)}
                  error={fieldError.name}
                  autoComplete="name"
                  placeholder="Your display name"
                  icon={<User className="size-[18px]" aria-hidden="true" />}
                  autoCapitalize="words"
                  disabled={busy}
                />
              )}
              <Field
                id="email"
                label="Email"
                type="email"
                value={email}
                onChange={(value) => updateField('email', value)}
                error={fieldError.email}
                autoComplete="email"
                placeholder="you@example.com"
                icon={<Mail className="size-[18px]" aria-hidden="true" />}
                inputMode="email"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                autoFocus={Boolean(onDismiss)}
              />
              <Field
                id="password"
                label="Password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(value) => updateField('password', value)}
                error={fieldError.password}
                hint={passwordHint}
                autoComplete={isSignup ? 'new-password' : 'current-password'}
                placeholder={isSignup ? 'At least 8 characters' : 'Enter your password'}
                icon={<Lock className="size-[18px]" aria-hidden="true" />}
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                trailing={
                  <button
                    type="button"
                    onClick={() => setShowPassword((visible) => !visible)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                    aria-controls="password"
                    title={showPassword ? 'Hide password' : 'Show password'}
                    disabled={busy}
                    className="tab-focus flex size-9 items-center justify-center rounded-lg text-white/45 transition-colors hover:bg-white/5 hover:text-white focus-visible:bg-white/5 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {showPassword ? (
                      <EyeOff className="size-[18px]" aria-hidden="true" />
                    ) : (
                      <Eye className="size-[18px]" aria-hidden="true" />
                    )}
                  </button>
                }
              />
            </div>

            {error && (
              <div
                role="alert"
                aria-live="assertive"
                className="mt-4 flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-500/10 px-3.5 py-3 text-sm text-red-200"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              aria-busy={busy}
              className="tab-focus mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-flame-500 to-flame-400 px-4 py-3 text-sm font-bold text-pitch-950 shadow-[0_12px_30px_-12px_rgba(255,107,44,0.8)] transition hover:brightness-105 active:scale-[0.995] disabled:cursor-not-allowed disabled:opacity-60 disabled:active:scale-100"
            >
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              {busy
                ? isSignup
                  ? 'Creating your account…'
                  : 'Signing you in…'
                : isSignup
                  ? 'Create account'
                  : 'Log in'}
            </button>
          </form>

          <p className="mt-6 flex items-center justify-center gap-1.5 text-center text-xs leading-relaxed text-white/40">
            <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
            One account for live scores, predictions, chat and alerts.
          </p>
        </section>
      </div>
    </main>
  );
}

function BrandMark({ className }: { className?: string }) {
  return (
    <span
      className={`relative inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-flame-400 to-flame-500 text-lg font-black text-pitch-950 shadow-[0_10px_24px_-10px_rgba(255,107,44,0.9)] ${className ?? ''}`}
      aria-hidden="true"
    >
      K
      <span className="absolute -top-1 -right-1 size-2.5 rounded-full border-2 border-pitch-900 bg-gold-400" />
    </span>
  );
}

function Field({
  id,
  label,
  type = 'text',
  value,
  onChange,
  error,
  hint,
  autoComplete,
  placeholder,
  icon,
  trailing,
  inputMode,
  autoCapitalize,
  spellCheck,
  disabled,
  autoFocus,
}: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  hint?: ReactNode;
  autoComplete: string;
  placeholder?: string;
  icon?: ReactNode;
  trailing?: ReactNode;
  inputMode?: 'email' | 'text';
  autoCapitalize?: 'none' | 'words';
  spellCheck?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const descriptionId = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[13px] font-semibold text-white/80">
        {label}
      </label>
      <div className="relative">
        {icon && (
          <span
            className={`pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 ${
              error ? 'text-red-300/80' : 'text-white/35'
            }`}
            aria-hidden="true"
          >
            {icon}
          </span>
        )}
        <input
          id={id}
          name={id}
          type={type}
          value={value}
          autoComplete={autoComplete}
          placeholder={placeholder}
          inputMode={inputMode}
          autoCapitalize={autoCapitalize}
          spellCheck={spellCheck}
          disabled={disabled}
          autoFocus={autoFocus}
          aria-invalid={error ? true : undefined}
          aria-describedby={descriptionId}
          onChange={(e) => onChange(e.target.value)}
          className={`tab-focus w-full rounded-xl border bg-pitch-950/60 py-2.5 text-sm text-white placeholder-white/30 transition outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
            icon ? 'pl-10' : 'pl-3.5'
          } ${trailing ? 'pr-12' : 'pr-3.5'} ${
            error
              ? 'border-red-400/70 focus:border-red-300 focus:ring-4 focus:ring-red-500/10'
              : 'border-white/12 hover:border-white/25 focus:border-flame-400 focus:ring-4 focus:ring-flame-500/10'
          }`}
        />
        {trailing && (
          <div className="absolute inset-y-0 right-0 flex items-center pr-1.5">{trailing}</div>
        )}
      </div>
      {error ? (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-1.5 flex items-start gap-1.5 text-xs text-red-300"
        >
          <AlertCircle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="mt-1.5 text-xs">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
