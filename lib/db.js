'use strict';
const { createClient } = require('@supabase/supabase-js');
const mysql2 = require('mysql2');
const mysql = require('mysql2/promise');

const DB_ENGINE = process.env.DB_ENGINE || 'supabase';
const escapeId = mysql2.escapeId;

let _supabase = null;
const getSupabase = () => {
  if (!_supabase) {
    _supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );
  }
  return _supabase;
};
const supabase = new Proxy({}, { get: (_, prop) => getSupabase()[prop] });

let _mysqlPool = null;
const getMysqlPool = () => {
  if (!_mysqlPool) {
    _mysqlPool = mysql.createPool({
      host: process.env.MYSQL_HOST,
      port: Number(process.env.MYSQL_PORT) || 3306,
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD,
      database: process.env.MYSQL_DATABASE,
      // mysql2 refuses MySQL 8's default auth plugin unless this is set or a TLS connection is
      // used (it won't fetch the server's RSA key over a plaintext connection otherwise). Fine
      // for a private/internal DB; revisit if GCP's MySQL is ever reachable over a public path.
      allowPublicKeyRetrieval: true,
      waitForConnections: true,
      connectionLimit: 10,
    });
  }
  return _mysqlPool;
};

// ─── camelCase ↔ snake_case conversion ────────────────────────────────────────

const camelToSnake = s => s.replace(/([A-Z])/g, c => '_' + c.toLowerCase());
const snakeToCamel = s => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

const toSnake = obj => {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [camelToSnake(k), v]));
};

const toCamel = obj => {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [snakeToCamel(k), v]));
};

const rowsToCamel = rows => (rows || []).map(toCamel);

// Fetch all rows in parallel pages (get count, then all pages simultaneously).
// Only needed on the Supabase/PostgREST side, which caps each request at ~1000 rows.
// MySQL has no such per-query cap, so its queries below just select everything in one go.
const PAGE = 1000;
async function fetchAllParallel(table, applyFilters) {
  const { count, error: countErr } = await applyFilters(supabase.from(table).select('*', { count: 'exact', head: true }));
  if (countErr) throw new Error(`[db ${table}] ${countErr.message}`);
  if (!count) return [];
  const numPages = Math.ceil(count / PAGE);
  const results = await Promise.all(
    Array.from({ length: numPages }, (_, i) =>
      applyFilters(supabase.from(table).select('*').range(i * PAGE, (i + 1) * PAGE - 1))
    )
  );
  const rows = [];
  for (const { data, error } of results) {
    if (error) throw new Error(`[db ${table}] ${error.message}`);
    rows.push(...(data || []));
  }
  return rows;
}

// ─── filter normalization (shared by both backends) ───────────────────────────
// A filter value is either a plain value (implicit `eq`) or a single-key operator
// object: { neq: v }, { lt: v }, { gte: v }, { in: [...] }, { notIn: [...] },
// { ilike: v } (case-insensitive exact match — no wildcards, matching how `.ilike()`
// is actually used in this app).
function normalizeFilters(filters) {
  const snake = toSnake(filters);
  return Object.entries(snake).map(([col, v]) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const [op, val] = Object.entries(v)[0];
      return { col, op, val };
    }
    return { col, op: 'eq', val: v };
  });
}

function applySupabaseFilters(q, filters) {
  for (const { col, op, val } of normalizeFilters(filters)) {
    if (op === 'eq') q = q.eq(col, val);
    else if (op === 'neq') q = q.neq(col, val);
    else if (op === 'lt') q = q.lt(col, val);
    else if (op === 'gte') q = q.gte(col, val);
    else if (op === 'in') q = q.in(col, val);
    else if (op === 'notIn') q = q.not(col, 'in', `(${val.map(x => `"${x}"`).join(',')})`);
    else if (op === 'ilike') q = q.ilike(col, val);
    else throw new Error(`[db] unsupported filter op: ${op}`);
  }
  return q;
}

function buildMysqlWhere(filters) {
  const clauses = [];
  const params = [];
  for (const { col, op, val } of normalizeFilters(filters)) {
    const id = escapeId(col);
    if (op === 'eq') { clauses.push(`${id} = ?`); params.push(val); }
    else if (op === 'neq') { clauses.push(`${id} != ?`); params.push(val); }
    else if (op === 'lt') { clauses.push(`${id} < ?`); params.push(val); }
    else if (op === 'gte') { clauses.push(`${id} >= ?`); params.push(val); }
    else if (op === 'in') { clauses.push(`${id} IN (${val.map(() => '?').join(',')})`); params.push(...val); }
    else if (op === 'notIn') { clauses.push(`${id} NOT IN (${val.map(() => '?').join(',')})`); params.push(...val); }
    else if (op === 'ilike') { clauses.push(`LOWER(${id}) = LOWER(?)`); params.push(val); }
    else throw new Error(`[db] unsupported filter op: ${op}`);
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
}

// ─── DB helpers ────────────────────────────────────────────────────────────────

const db = {
  // Select all rows from a table
  async all(table) {
    if (DB_ENGINE === 'mysql') {
      const [rows] = await getMysqlPool().query(`SELECT * FROM ${escapeId(table)}`);
      return rowsToCamel(rows);
    }
    const rows = await fetchAllParallel(table, q => q);
    return rowsToCamel(rows);
  },

  // Select rows matching a filter object (plain value = eq; see normalizeFilters for operators)
  async where(table, filters) {
    if (DB_ENGINE === 'mysql') {
      const { where, params } = buildMysqlWhere(filters);
      const [rows] = await getMysqlPool().query(`SELECT * FROM ${escapeId(table)} ${where}`, params);
      return rowsToCamel(rows);
    }
    const rows = await fetchAllParallel(table, q => applySupabaseFilters(q, filters));
    return rowsToCamel(rows);
  },

  // Find a single row by id
  async findById(table, id) {
    if (DB_ENGINE === 'mysql') {
      const [rows] = await getMysqlPool().query(`SELECT * FROM ${escapeId(table)} WHERE id = ? LIMIT 1`, [id]);
      return rows[0] ? toCamel(rows[0]) : null;
    }
    const { data, error } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`[db.findById ${table}] ${error.message}`);
    return toCamel(data);
  },

  // Find a single row by an arbitrary filter object
  async findOne(table, filters) {
    if (DB_ENGINE === 'mysql') {
      const { where, params } = buildMysqlWhere(filters);
      const [rows] = await getMysqlPool().query(`SELECT * FROM ${escapeId(table)} ${where} LIMIT 1`, params);
      return rows[0] ? toCamel(rows[0]) : null;
    }
    const { data, error } = await applySupabaseFilters(supabase.from(table).select('*'), filters).maybeSingle();
    if (error) throw new Error(`[db.findOne ${table}] ${error.message}`);
    return toCamel(data);
  },

  // Count rows matching a filter object
  async count(table, filters = {}) {
    if (DB_ENGINE === 'mysql') {
      const { where, params } = buildMysqlWhere(filters);
      const [rows] = await getMysqlPool().query(`SELECT COUNT(*) as c FROM ${escapeId(table)} ${where}`, params);
      return rows[0].c;
    }
    const { count, error } = await applySupabaseFilters(supabase.from(table).select('*', { count: 'exact', head: true }), filters);
    if (error) throw new Error(`[db.count ${table}] ${error.message}`);
    return count;
  },

  // Insert one row (data in camelCase)
  async insert(table, data) {
    if (DB_ENGINE === 'mysql') {
      const row = toSnake(data);
      const cols = Object.keys(row);
      await getMysqlPool().query(
        `INSERT INTO ${escapeId(table)} (${cols.map(c => escapeId(c)).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
        cols.map(c => row[c])
      );
      return true;
    }
    const { error } = await supabase.from(table).insert(toSnake(data));
    if (error) throw new Error(`[db.insert ${table}] ${error.message}`);
    return true;
  },

  // Insert multiple rows
  async insertMany(table, rows) {
    if (!rows.length) return true;
    if (DB_ENGINE === 'mysql') {
      const snakeRows = rows.map(toSnake);
      const cols = Object.keys(snakeRows[0]);
      const placeholders = snakeRows.map(() => `(${cols.map(() => '?').join(',')})`).join(',');
      const params = snakeRows.flatMap(r => cols.map(c => r[c]));
      await getMysqlPool().query(
        `INSERT INTO ${escapeId(table)} (${cols.map(c => escapeId(c)).join(',')}) VALUES ${placeholders}`,
        params
      );
      return true;
    }
    const { error } = await supabase.from(table).insert(rows.map(toSnake));
    if (error) throw new Error(`[db.insertMany ${table}] ${error.message}`);
    return true;
  },

  // Update row by id (updates in camelCase)
  async updateById(table, id, updates) {
    if (DB_ENGINE === 'mysql') {
      const row = toSnake(updates);
      const cols = Object.keys(row);
      await getMysqlPool().query(
        `UPDATE ${escapeId(table)} SET ${cols.map(c => `${escapeId(c)} = ?`).join(',')} WHERE id = ?`,
        [...cols.map(c => row[c]), id]
      );
      return true;
    }
    const { error } = await supabase.from(table).update(toSnake(updates)).eq('id', id);
    if (error) throw new Error(`[db.updateById ${table}] ${error.message}`);
    return true;
  },

  // Update rows matching a column value
  async updateWhere(table, col, val, updates) {
    const snakeCol = camelToSnake(col);
    if (DB_ENGINE === 'mysql') {
      const row = toSnake(updates);
      const cols = Object.keys(row);
      await getMysqlPool().query(
        `UPDATE ${escapeId(table)} SET ${cols.map(c => `${escapeId(c)} = ?`).join(',')} WHERE ${escapeId(snakeCol)} = ?`,
        [...cols.map(c => row[c]), val]
      );
      return true;
    }
    const { error } = await supabase.from(table).update(toSnake(updates)).eq(snakeCol, val);
    if (error) throw new Error(`[db.updateWhere ${table}] ${error.message}`);
    return true;
  },

  // Delete by id
  async deleteById(table, id) {
    if (DB_ENGINE === 'mysql') {
      await getMysqlPool().query(`DELETE FROM ${escapeId(table)} WHERE id = ?`, [id]);
      return true;
    }
    const { error } = await supabase.from(table).delete().eq('id', id);
    if (error) throw new Error(`[db.deleteById ${table}] ${error.message}`);
    return true;
  },

  // Update rows matching a filter object (supports the full operator set, e.g. {in: [...]} —
  // unlike updateWhere above, which only takes a single column/value equality pair)
  async updateManyWhere(table, filters, updates) {
    if (DB_ENGINE === 'mysql') {
      const { where, params } = buildMysqlWhere(filters);
      const row = toSnake(updates);
      const cols = Object.keys(row);
      await getMysqlPool().query(
        `UPDATE ${escapeId(table)} SET ${cols.map(c => `${escapeId(c)} = ?`).join(',')} ${where}`,
        [...cols.map(c => row[c]), ...params]
      );
      return true;
    }
    const { error } = await applySupabaseFilters(supabase.from(table).update(toSnake(updates)), filters);
    if (error) throw new Error(`[db.updateManyWhere ${table}] ${error.message}`);
    return true;
  },

  // Delete rows matching a filter object
  async deleteWhere(table, filters) {
    if (DB_ENGINE === 'mysql') {
      const { where, params } = buildMysqlWhere(filters);
      await getMysqlPool().query(`DELETE FROM ${escapeId(table)} ${where}`, params);
      return true;
    }
    const { error } = await applySupabaseFilters(supabase.from(table).delete(), filters);
    if (error) throw new Error(`[db.deleteWhere ${table}] ${error.message}`);
    return true;
  },

  // Upsert (for telegram_users, properties, etc.) — onConflict is a comma-separated
  // column-name string, same format Supabase's `.upsert(..., {onConflict})` already expects.
  async upsert(table, data, onConflict) {
    if (DB_ENGINE === 'mysql') {
      return db.upsertMany(table, [data], onConflict);
    }
    const { error } = await supabase.from(table).upsert(toSnake(data), { onConflict });
    if (error) throw new Error(`[db.upsert ${table}] ${error.message}`);
    return true;
  },

  // Batch upsert across an arbitrary table (used by the generic Google Sheets sync/archive
  // code, which passes table name and conflict column(s) in as variables)
  async upsertMany(table, rows, onConflict) {
    if (!rows.length) return true;
    if (DB_ENGINE === 'mysql') {
      const snakeRows = rows.map(toSnake);
      const cols = Object.keys(snakeRows[0]);
      const placeholders = snakeRows.map(() => `(${cols.map(() => '?').join(',')})`).join(',');
      const params = snakeRows.flatMap(r => cols.map(c => r[c]));
      const conflictCols = String(onConflict).split(',').map(c => c.trim());
      const updateCols = cols.filter(c => !conflictCols.includes(c));
      const updateTargets = updateCols.length ? updateCols : cols;
      const updateClause = updateTargets.map(c => `${escapeId(c)} = VALUES(${escapeId(c)})`).join(',');
      await getMysqlPool().query(
        `INSERT INTO ${escapeId(table)} (${cols.map(c => escapeId(c)).join(',')}) VALUES ${placeholders} ON DUPLICATE KEY UPDATE ${updateClause}`,
        params
      );
      return true;
    }
    const { error } = await supabase.from(table).upsert(rows.map(toSnake), { onConflict });
    if (error) throw new Error(`[db.upsertMany ${table}] ${error.message}`);
    return true;
  },

  // Get / set properties (replaces PropertiesService)
  async getProp(key) {
    if (DB_ENGINE === 'mysql') {
      const [rows] = await getMysqlPool().query('SELECT value FROM properties WHERE `key` = ? LIMIT 1', [key]);
      return rows[0] ? rows[0].value : null;
    }
    const { data } = await supabase.from('properties').select('value').eq('key', key).maybeSingle();
    return data ? data.value : null;
  },

  async setProp(key, value) {
    if (DB_ENGINE === 'mysql') {
      await getMysqlPool().query(
        'INSERT INTO properties (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [key, value]
      );
      return;
    }
    const { error } = await supabase.from('properties').upsert({ key, value }, { onConflict: 'key' });
    if (error) throw new Error(`[db.setProp] ${error.message}`);
  },

  // Raw supabase client for advanced queries — only meaningful when DB_ENGINE=supabase.
  // Any api.js code still using this directly needs porting to a db.* function above
  // before it will work under DB_ENGINE=mysql.
  client: supabase,
};

module.exports = { db, supabase, toCamel, toSnake, rowsToCamel, camelToSnake, snakeToCamel };
