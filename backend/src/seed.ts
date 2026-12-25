import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { hashPassword } from './services/auth.js';
import { runMigrations } from './migrate.js';

const TEAM_A = 'Mumbai Mavericks';
const TEAM_B = 'Chennai Chargers';

const BATTERS_A = ['Rohit Sharma', 'Ishan Kishan', 'Suryakumar Yadav', 'Tilak Varma', 'Hardik Pandya', 'Tim David'];
const BOWLERS_A = ['Jasprit Bumrah', 'Trent Boult', 'Piyush Chawla', 'Gerald Coetzee', 'Kumar Kartikeya'];
const BATTERS_B = ['Ruturaj Gaikwad', 'Devon Conway', 'Ajinkya Rahane', 'Shivam Dube', 'Ravindra Jadeja', 'MS Dhoni'];
const BOWLERS_B = ['Deepak Chahar', 'Mustafizur Rahman', 'Matheesha Pathirana', 'Jadeja', 'Tushar Deshpande'];

async function seedAdmin(pool: ReturnType<typeof createPool>) {
  const config = loadConfig();
  const email = (config.admin.email ?? 'admin@krikbuzz.live').toLowerCase();
  const password = config.admin.password ?? 'ChangeMe!Admin123';
  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rows[0]) {
    console.log(`[seed] admin already exists: ${email}`);
    return;
  }
  await pool.query(
    `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'admin')`,
    [email, await hashPassword(password), config.admin.name],
  );
  console.log(`[seed] created admin: ${email}`);
}

async function seedDemoMatch(pool: ReturnType<typeof createPool>) {
  const existing = await pool.query('SELECT id FROM matches WHERE id = $1', ['demo']);
  if (existing.rows[0]) {
    console.log('[seed] demo match already exists');
    return;
  }
  const orders = {
    [TEAM_A]: BATTERS_A,
    [TEAM_B]: BATTERS_B,
  };
  const simState = {
    phase: 'innings1',
    orders,
    striker: BATTERS_A[0],
    nonStriker: BATTERS_A[1],
    nextBatterIndex: 2,
    bowlerIndex: 0,
    bowler: BOWLERS_B[0],
  };
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, venue, format, overs_per_innings, max_wickets, status, sim_enabled, sim_state)
     VALUES ('demo', $1, $2, $3, $4, 'T20', 6, 6, 'live', true, $5)`,
    ['Krikbuzz Demo — T20 Showdown', TEAM_A, TEAM_B, 'Wankhede Stadium, Mumbai', JSON.stringify(simState)],
  );
  await pool.query(
    `INSERT INTO innings (match_id, loop, number, batting_team, bowling_team)
     VALUES ('demo', 1, 1, $1, $2)`,
    [TEAM_A, TEAM_B],
  );
  console.log('[seed] created demo match with innings 1');
}

async function main() {
  const config = loadConfig();
  await runMigrations(config.databaseUrl, config.databaseSsl ?? undefined);
  const pool = createPool(config);
  try {
    await seedAdmin(pool);
    await seedDemoMatch(pool);
    console.log('[seed] done');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[seed] failed:', error);
  process.exitCode = 1;
});
