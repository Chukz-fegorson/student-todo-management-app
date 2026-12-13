/*
 * StudyFlow — sync the LIVE (Neon) database INTO the LOCAL Postgres.
 *
 * Direction:  cloud  ->  local
 *
 * Behaviour: MERGE / UPSERT. Live rows are inserted or updated by primary key.
 *   - Existing local rows with the same PK are UPDATED to match live.
 *   - New live rows are INSERTED.
 *   - Local-only rows are LEFT UNTOUCHED (never deleted).
 *
 * This keeps your local database as "live data + whatever you added locally".
 *
 * Usage:
 *   node scripts/sync-cloud-to-local.cjs
 *   node scripts/sync-cloud-to-local.cjs --tables sf_users,sf_schools   # subset
 *   node scripts/sync-cloud-to-local.cjs --dry-run                     # count only
 *
 * Requirements:
 *   - server/.env.production.local  (created by `vercel env pull`)
 *   - server/.env                   (local DATABASE_URL)
 *   - server/node_modules/pg
 */

const fs = require("fs");
const path = require("path");
const { Client } = require(path.join(__dirname, "..", "server", "node_modules", "pg"));

const SERVER_DIR = path.join(__dirname, "..", "server");

function readEnvUrl(file, key) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${file}`);
  const line = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((l) => l.trim().startsWith(key + "="));
  if (!line) throw new Error(`${key} not found in ${file}`);
  return line.split("=").slice(1).join("=").trim().replace(/^"|"$/g, "");
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const onlyArg = args.find((a) => a.startsWith("--tables"));
const onlyTables = onlyArg
  ? (onlyArg.includes("=") ? onlyArg.split("=")[1] : args[args.indexOf(onlyArg) + 1])
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : null;

const CLOUD_URL = readEnvUrl(path.join(SERVER_DIR, ".env.production.local"), "DATABASE_URL");
const LOCAL_URL = readEnvUrl(path.join(SERVER_DIR, ".env"), "DATABASE_URL");

// pg v8 prints a noisy SSL-mode warning; silence it.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (!/SSL modes/.test(w.message || "")) console.warn(w.message);
});

async function listTables(client) {
  const r = await client.query(
    `select table_name from information_schema.tables
     where table_schema='public' and table_name like 'sf_%'
     order by table_name`
  );
  return r.rows.map((x) => x.table_name);
}

// Primary-key columns for a table (needed to build the ON CONFLICT clause).
async function pkColumns(client, table) {
  const r = await client.query(
    `select a.attname
       from pg_index i
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary
      order by array_position(i.indkey, a.attnum)`,
    [table]
  );
  return r.rows.map((x) => x.attname);
}

async function main() {
  const cloud = new Client({ connectionString: CLOUD_URL, ssl: { rejectUnauthorized: false } });
  const local = new Client({ connectionString: LOCAL_URL });
  await cloud.connect();
  await local.connect();

  // Neon's pooled endpoint may leave search_path empty; qualify everything to
  // the public schema so unqualified table names resolve.
  await cloud.query("SET search_path TO public");
  await local.query("SET search_path TO public");

  try {
    let tables = await listTables(cloud);
    if (onlyTables) tables = tables.filter((t) => onlyTables.includes(t));

    console.log(`Merging ${tables.length} tables: cloud -> local (upsert by primary key)`);

    if (dryRun) {
      for (const t of tables) {
        const c = await cloud.query(`select count(*)::int n from "public"."${t}"`);
        console.log(`  ${t}: ${c.rows[0].n} live rows`);
      }
      return;
    }

    await local.query("BEGIN");
    // Defer FK/constraint triggers so any insertion order works.
    await local.query("SET session_replication_role = replica");

    let inserted = 0;
    let updated = 0;

    for (const t of tables) {
      const rows = (await cloud.query(`SELECT * FROM "public"."${t}"`)).rows;
      if (rows.length === 0) {
        console.log(`  ${t}: 0 live rows (nothing to merge)`);
        continue;
      }
      const cols = Object.keys(rows[0]);
      const colList = cols.map((c) => `"${c}"`).join(", ");
      const pk = await pkColumns(local, `public."${t}"`);
      const pkList = pk.map((c) => `"${c}"`).join(", ");

      // Build a per-row upsert. Use a batched statement with ON CONFLICT.
      const updateCols = cols.filter((c) => !pk.includes(c));
      const setClause = updateCols.length
        ? `DO UPDATE SET ${updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ")}`
        : "DO NOTHING";
      const conflict = pk.length
        ? `ON CONFLICT (${pkList}) ${setClause}`
        : ""; // no PK -> plain insert (merge duplicates possible)

      const BATCH = 200;
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const values = [];
        const placeholders = batch
          .map((row, ri) => {
            const ph = cols.map((c, ci) => {
              values.push(row[c]);
              return `$${ri * cols.length + ci + 1}`;
            });
            return `(${ph.join(", ")})`;
          })
          .join(", ");
        const res = await local.query(
          `INSERT INTO "public"."${t}" (${colList}) VALUES ${placeholders} ${conflict}`,
          values
        );
        // rowCount counts inserted+updated for upserts
        if (pk.length) updated += res.rowCount;
        else inserted += res.rowCount;
      }
      console.log(`  ${t}: merged ${rows.length} live rows`);
    }

    await local.query("SET session_replication_role = DEFAULT");
    await local.query("COMMIT");
    console.log(
      `\nDone. ${tables.length} tables merged into the local database (local-only rows preserved).`
    );
  } catch (err) {
    await local.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await cloud.end().catch(() => {});
    await local.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error("Sync failed:", e.message);
  process.exit(1);
});
