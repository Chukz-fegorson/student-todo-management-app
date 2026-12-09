async function tableHasColumns(pool, tableName, columnNames = []) {
  const required = Array.from(
    new Set(
      (Array.isArray(columnNames) ? columnNames : [])
        .map((entry) => String(entry || "").trim().toLowerCase())
        .filter(Boolean)
    )
  );

  if (!required.length) return true;

  const result = await pool.query(
    `
      SELECT LOWER(column_name) AS column_name
      FROM information_schema.columns
      WHERE table_schema = CURRENT_SCHEMA()
        AND table_name = $1
        AND LOWER(column_name) = ANY($2::text[])
    `,
    [tableName, required]
  );

  const discovered = new Set(result.rows.map((row) => row.column_name));
  return required.every((entry) => discovered.has(entry));
}

async function createIndexIfColumnsExist(pool, { tableName, columnNames, sql }) {
  if (!sql) return false;
  const canCreate = await tableHasColumns(pool, tableName, columnNames);
  if (!canCreate) return false;
  await pool.query(sql);
  return true;
}

module.exports = {
  tableHasColumns,
  createIndexIfColumnsExist,
};
