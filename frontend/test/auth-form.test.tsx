import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthForm } from '../src/components/AuthForm';

const login = vi.fn();
const signup = vi.fn();

vi.mock('../src/lib/auth', () => ({
  useAuth: () => ({ login, signup }),
}));

describe('AuthForm', () => {
  beforeEach(() => {
    login.mockReset();
    signup.mockReset();
  });

  it('hides the password by default and toggles visibility with the eye button', () => {
    render(<AuthForm />);
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    expect(password.type).toBe('password');

    const show = screen.getByRole('button', { name: 'Show password' });
    expect(show.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(show);

    expect(password.type).toBe('text');
    const hide = screen.getByRole('button', { name: 'Hide password' });
    expect(hide.getAttribute('aria-pressed')).toBe('true');
    expect(hide.getAttribute('aria-controls')).toBe('password');

    fireEvent.click(hide);
    expect(password.type).toBe('password');
  });

  it('switches between login and signup, showing the name field only on signup', () => {
    render(<AuthForm />);
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Log in' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: 'Sign up' }));
    expect(screen.getByLabelText('Name')).not.toBeNull();
    expect(screen.getByLabelText('Email').getAttribute('autocomplete')).toBe('email');
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('new-password');
    expect(screen.getByRole('button', { name: 'Create account' })).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Log in' }));
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('current-password');
  });

  it('validates fields client-side and focuses the first invalid field', () => {
    render(<AuthForm />);
    fireEvent.submit(screen.getByRole('button', { name: 'Log in' }).closest('form')!);

    expect(screen.getByText('Email is required')).not.toBeNull();
    expect(screen.getByText('Password is required')).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
    expect(login).not.toHaveBeenCalled();
  });

  it('shows password progress hint on signup and submits trimmed credentials', async () => {
    login.mockResolvedValue(undefined);
    render(<AuthForm />);
    fireEvent.click(screen.getByRole('tab', { name: 'Sign up' }));
    expect(screen.getByText('Use at least 8 characters')).not.toBeNull();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'longenough' } });
    expect(screen.getByText('Password length looks good')).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Log in' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: '  fan@example.com  ' } });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'supersecret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('text');

    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('fan@example.com', 'supersecret'));
  });

  it('shows a friendly error banner when login fails', async () => {
    login.mockRejectedValue(new Error('Invalid email or password'));
    render(<AuthForm />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'fan@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrongpass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Invalid email or password');
  });

  it('shows the guest prompt reason and lets them return to the match', () => {
    const onDismiss = vi.fn();
    render(<AuthForm reason="Log in to lock your prediction." onDismiss={onDismiss} />);
    expect(screen.getByText('Log in to lock your prediction.')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to match' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
