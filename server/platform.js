/** Shared database, API errors, and request infrastructure for OtlobAUC. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Hash a secret or canonical request payload before storing it. */
export function digest(value) {
  const hash = createHash('sha256').update(value).digest('hex');
  return hash;
}

/**
 * Execute a workflow on a single client and roll back partial writes on failure.
 * @template T
 * @param {import('pg').Pool} pool Database connection pool.
 * @param {(client: import('pg').PoolClient) => Promise<T>} run Work to execute inside the transaction.
 * @returns {Promise<T>} Committed workflow result.
 */
export async function transaction(pool, run) {
  const client = await pool.connect();
  const afterCommit = [];
  client.afterCommit = (task) => afterCommit.push(task);
  let result;
  try {
    await client.query('BEGIN');
    result = await run(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    delete client.afterCommit;
    client.release();
  }
  // Provider calls (such as card refunds) run only once their reservation has committed.
  for (const task of afterCommit) {
    try {
      await task();
    } catch {
      // A failed provider call stays pending in the database and is retried by recovery.
    }
  }
  return result;
}

/** Queue work for after the surrounding transaction commits, or run it now outside one. */
export async function afterCommit(client, task) {
  if (client.afterCommit) client.afterCommit(task);
  else await task();
}

/** The S06–S10 clock. Tests replace it to move time forward. */
export const realClock = { now: () => new Date() };

/** Run ordered migrations once, holding a database lock across concurrent starts. */
export async function migrate(pool) {
  const directory = new URL('./migrations/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(552051)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const applied = await client.query('SELECT name FROM schema_migrations');
    const existing = new Set(applied.rows.map(({ name }) => name));
    for (const name of names) {
      if (existing.has(name)) continue;
      const sql = await readFile(new URL(name, directory), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
    }
  });
}

/** Read a required bounded string from JSON or multipart input. */
export function requiredText(value, field, maximum = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new ApiError(400, 'INVALID_INPUT', `Enter a valid ${field}.`);
  }
  const result = value.trim();
  return result;
}

/** Log request outcomes with a correlation ID and omit paths and bodies containing user data. */
export function requestLog(log) {
  return (req, res, next) => {
    const started = Date.now();
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('Cache-Control', 'no-store');
    res.once('finish', () => log({
      requestId: req.requestId, method: req.method, status: res.statusCode, elapsedMs: Date.now() - started,
    }));
    next();
  };
}

/** Map known failures to the documented JSON envelope. */
export function errorResponse(log) {
  return (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ApiError) {
      return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    }
    if (error.type === 'entity.parse.failed' || error.code?.startsWith('LIMIT_')) {
      return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Invalid request body or upload.' } });
    }
    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'BODY_TOO_LARGE', message: 'Request body is too large.' } });
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: { code: 'CONFLICT', message: 'This record already exists.' } });
    }
    log({ requestId: req.requestId, event: 'request_failed', type: error.name, code: error.code ?? null });
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
  };
}
