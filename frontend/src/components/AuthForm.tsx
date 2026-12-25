import { useState, type FormEvent } from 'react';
import { useAuth } from '../lib/auth';
import {
  friendlyError,
  validateEmail,
  validateName,
  validatePassword,
} from '../lib/validation';

type Mode = 'login' | 'signup';

export function AuthForm() {
  const { login, signup } = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const errors: Record<string, string> = {};
    const emailError = validateEmail(email);
    if (emailError) errors.email = emailError;
    const passwordError = validatePassword(password);
    if (passwordError) errors.password = passwordError;
    if (mode === 'signup') {
      const nameError = validateName(name);
      if (nameError) errors.name = nameError;
    }
    setFieldError(errors);
    if (Object.keys(errors).length > 0) return;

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

  return (
    <div className="flex min-h-full items-center justify-center p-4">
      <form
        onSubmit={onSubmit}
        noValidate
        className="w-full max-w-sm rounded-2xl border border-white/10 bg-pitch-900 p-6 shadow-2xl"
      >
        <h1 className="text-2xl font-black tracking-tight">
          Krikbuzz <span className="text-flame-500">Live</span>
        </h1>
        <p className="mt-1 mb-5 text-sm text-white/60">
          {mode === 'login' ? 'Welcome back, fan.' : 'Join the match centre.'}
        </p>

        <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-pitch-800 p-1" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            className={`tab-focus rounded-md py-2 text-sm font-semibold ${mode === 'login' ? 'bg-flame-500 text-pitch-950' : 'text-white/70'}`}
            onClick={() => setMode('login')}
          >
            Log in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signup'}
            className={`tab-focus rounded-md py-2 text-sm font-semibold ${mode === 'signup' ? 'bg-flame-500 text-pitch-950' : 'text-white/70'}`}
            onClick={() => setMode('signup')}
          >
            Sign up
          </button>
        </div>

        {mode === 'signup' && (
          <Field
            id="name"
            label="Name"
            value={name}
            onChange={setName}
            error={fieldError.name}
            autoComplete="name"
          />
        )}
        <Field
          id="email"
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          error={fieldError.email}
          autoComplete="email"
        />
        <Field
          id="password"
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fieldError.password}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
        />

        {error && (
          <p className="mb-3 rounded-lg bg-red-500/15 px-3 py-2 text-sm text-red-300" role="alert">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="tab-focus w-full rounded-lg bg-flame-500 py-3 font-bold text-pitch-950 disabled:opacity-60"
        >
          {busy ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Create account'}
        </button>
      </form>
    </div>
  );
}

function Field({
  id,
  label,
  type = 'text',
  value,
  onChange,
  error,
  autoComplete,
}: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  autoComplete: string;
}) {
  return (
    <div className="mb-4">
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-white/80">
        {label}
      </label>
      <input
        id={id}
        name={id}
        type={type}
        value={value}
        autoComplete={autoComplete}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)}
        className="tab-focus w-full rounded-lg border border-white/15 bg-pitch-800 px-3 py-2.5 text-white placeholder-white/40 focus:border-flame-400"
      />
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
