/**
 * Client-side input validation. The server re-validates everything with Zod —
 * these checks exist only to give immediate, accessible feedback.
 */

export function validateEmail(value: string): string | null {
  const email = value.trim();
  if (!email) return 'Email is required';
  if (email.length > 254) return 'Email is too long';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address';
  return null;
}

export function validatePassword(value: string): string | null {
  if (!value) return 'Password is required';
  if (value.length < 8) return 'Password must be at least 8 characters';
  if (value.length > 128) return 'Password is too long';
  return null;
}

export function validateName(value: string): string | null {
  const name = value.trim();
  if (!name) return 'Name is required';
  if (name.length > 80) return 'Name must be 80 characters or fewer';
  return null;
}

export function validateChatText(value: string): string | null {
  const text = value.trim();
  if (!text) return 'Type a message first';
  if (text.length > 280) return 'Messages are limited to 280 characters';
  return null;
}

export function validateQuestion(value: string): string | null {
  const question = value.trim();
  if (!question) return 'Ask a question first';
  if (question.length > 500) return 'Questions are limited to 500 characters';
  return null;
}

export function friendlyError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return 'Something went wrong. Please try again.';
}
