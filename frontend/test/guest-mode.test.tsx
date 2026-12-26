import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatPanel } from '../src/components/ChatPanel';
import { PredictionPanel } from '../src/components/PredictionPanel';
import type { PredictionWindow } from '../src/lib/types';

const mocks = vi.hoisted(() => ({
  user: null as { id: string; name: string; role: string } | null,
  useMyPredictions: vi.fn(),
  useChatHistory: vi.fn(),
}));

vi.mock('../src/lib/auth', () => ({
  useAuth: () => ({ user: mocks.user }),
}));

vi.mock('../src/lib/useLiveMatch', () => ({
  useMyPredictions: mocks.useMyPredictions,
  useChatHistory: mocks.useChatHistory,
}));

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const windowData: PredictionWindow = { loop: 1, innings: 1, over: 0 };

describe('guest mode', () => {
  beforeEach(() => {
    mocks.user = null;
    mocks.useMyPredictions.mockReset().mockReturnValue({ data: undefined });
    mocks.useChatHistory.mockReset().mockReturnValue({
      data: { messages: [] },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
  });

  it('lets guests read chat but prompts login to send messages', () => {
    const onRequireAuth = vi.fn();
    renderWithQuery(<ChatPanel matchId="demo" onRequireAuth={onRequireAuth} />);

    expect(screen.getByText('Fan chat')).not.toBeNull();
    expect(screen.queryByLabelText('Chat message')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Log in to chat' }));
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
  });

  it('prompts guests to log in before predicting and skips the private query', () => {
    const onRequireAuth = vi.fn();
    renderWithQuery(
      <PredictionPanel matchId="demo" window={windowData} onRequireAuth={onRequireAuth} />,
    );

    expect(mocks.useMyPredictions).toHaveBeenCalledWith('demo', false);
    expect(screen.queryByRole('radiogroup', { name: 'Runs bucket' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Log in to predict' }));
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
  });

  it('shows the prediction picker and fetches private picks once logged in', () => {
    mocks.user = { id: 'u1', name: 'Fan', role: 'fan' };
    mocks.useMyPredictions.mockReturnValue({ data: { predictions: [] } });
    renderWithQuery(<PredictionPanel matchId="demo" window={windowData} />);

    expect(mocks.useMyPredictions).toHaveBeenCalledWith('demo', true);
    expect(screen.getByRole('radiogroup', { name: 'Runs bucket' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Lock my prediction' })).not.toBeNull();
  });
});
