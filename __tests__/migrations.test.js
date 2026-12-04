// sql/repair_missing_tables.sql is meant for databases where upgrade_v2.sql
// and upgrade_v2_2.sql were skipped. It must add exactly what they would have,
// run safely more than once, and leave jobs (and its hd/text2img modes) alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { MIGRATIONS } from './support/pg.js';

const file = name => readFileSync(new URL(`../sql/${name}`, import.meta.url), 'utf8');
const REPAIR = file('repair_missing_tables.sql');
const TABLES = ['star_payments', 'swap_projects', 'topup_orders'];

async function migrated() {
  const pg = new PGlite();
  for (const f of MIGRATIONS) await pg.exec(file(f));
  return pg;
}
// Column name/type/nullability/default, to compare a repaired table with a migrated one.
async function shape(pg, table) {
  const { rows } = await pg.query(`SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name`, [table]);
  return rows;
}

test('repair is a no-op on a fully migrated database, even run twice', async () => {
  const pg = await migrated();
  const before = await Promise.all(TABLES.map(t => shape(pg, t)));
  await pg.exec(REPAIR);
  await pg.exec(REPAIR);
  assert.deepEqual(await Promise.all(TABLES.map(t => shape(pg, t))), before);
});

test('repair recreates skipped tables exactly as the migrations define them, and keeps jobs modes', async () => {
  const reference = await migrated();
  const pg = await migrated();
  await pg.exec('DROP TABLE star_payments; DROP TABLE topup_orders; DROP TABLE swap_projects;');
  await pg.exec(REPAIR);
  for (const t of TABLES) assert.deepEqual(await shape(pg, t), await shape(reference, t), t);
  await pg.exec(`INSERT INTO users(id) VALUES ('u1');
    INSERT INTO jobs(id,user_id,mode,prompt,cost) VALUES (gen_random_uuid(),'u1','text2img','a cat',1),
                                                        (gen_random_uuid(),'u1','hd','animate',10);`);
});
