import { loadConfig } from '../config.js';
import { migrate } from './migrate.js';
import { createPool } from './pool.js';

const config = loadConfig();
const db = createPool(config);
try {
  const applied = await migrate(db, undefined, (m) => console.log(m));
  console.log(applied.length ? `done: ${applied.length} migration(s) applied` : 'database is up to date');
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await db.end();
}
