-- Bonus: wicket push notifications (Web Push / VAPID).

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id);

-- One-shot marker: a wicket ball is pushed exactly once, claimed atomically
-- by whichever worker instance gets there first.
ALTER TABLE balls ADD COLUMN IF NOT EXISTS push_notified_at timestamptz;
CREATE INDEX IF NOT EXISTS balls_wicket_push_idx
  ON balls(id) WHERE is_wicket AND push_notified_at IS NULL;
