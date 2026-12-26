import { describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { publishBallFastPath } from '../../src/services/outbox-relay.js';

describe('publishBallFastPath', () => {
  it('publishes only ball events so relay-owned events are not duplicated', async () => {
    const publish = vi.fn(async () => 1);
    const redis = { publish } as unknown as Redis;
    const events = [
      { type: 'leaderboard', matchId: 'demo', loop: 1 },
      { type: 'ball', seq: 42, matchId: 'demo' },
      { type: 'leaderboard', matchId: 'demo', loop: 1 },
    ];

    await publishBallFastPath(redis, 'kb', 'demo', events);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      'kb:channel:match:demo',
      JSON.stringify({ type: 'ball', seq: 42, matchId: 'demo' }),
    );
  });

  it('does nothing when there is no ball event', async () => {
    const publish = vi.fn(async () => 1);
    const redis = { publish } as unknown as Redis;

    await publishBallFastPath(redis, 'kb', 'demo', [{ type: 'leaderboard' }]);

    expect(publish).not.toHaveBeenCalled();
  });
});
