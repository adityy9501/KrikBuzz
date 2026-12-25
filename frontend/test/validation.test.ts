import { describe, expect, it } from 'vitest';
import {
  validateChatText,
  validateEmail,
  validateName,
  validatePassword,
  validateQuestion,
} from '../src/lib/validation';

describe('input validation', () => {
  it('validates emails', () => {
    expect(validateEmail('')).toBeTruthy();
    expect(validateEmail('not-an-email')).toBeTruthy();
    expect(validateEmail('fan@example.com')).toBeNull();
    expect(validateEmail('  fan@example.com  ')).toBeNull();
  });

  it('validates passwords', () => {
    expect(validatePassword('')).toBeTruthy();
    expect(validatePassword('short')).toBeTruthy();
    expect(validatePassword('long-enough-password')).toBeNull();
  });

  it('validates names', () => {
    expect(validateName('   ')).toBeTruthy();
    expect(validateName('x'.repeat(81))).toBeTruthy();
    expect(validateName('India Fan')).toBeNull();
  });

  it('limits chat length to 280', () => {
    expect(validateChatText('')).toBeTruthy();
    expect(validateChatText('x'.repeat(281))).toBeTruthy();
    expect(validateChatText('What a shot!')).toBeNull();
  });

  it('limits questions to 500', () => {
    expect(validateQuestion('')).toBeTruthy();
    expect(validateQuestion('q'.repeat(501))).toBeTruthy();
    expect(validateQuestion('Who is the top scorer?')).toBeNull();
  });
});
