/** Account credentials, revocable sessions, and private identity review. */
import { randomBytes, randomUUID, scrypt as deriveKey, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router } from 'express';
import multer from 'multer';
import { emailError, MAX_ID_FILE_BYTES, phoneError } from '../src/domain/validation.js';
import { ApiError, digest, requiredText, transaction } from './platform.js';
import { requestNotification } from './notify.js';

const scrypt = promisify(deriveKey);
const dummySalt = '00'.repeat(16);
const sessionAge = 8 * 60 * 60 * 1000;
const cookieName = 'otlobauc_session';
const upload = multer({ limits: { fileSize: MAX_ID_FILE_BYTES, files: 1, fields: 10 } }).single('idFile');

/** Derive a salted password hash using the same cost for every account. */
export async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scrypt(password, salt, 64);
  const result = `${salt}:${key.toString('hex')}`;
  return result;
}

/** Return only account fields that the authorized viewer needs. */
export async function readAccount(db, accountId) {
  const { rows: [account] } = await db.query(
    'SELECT id, email, name, phone, affiliation, email_verified FROM accounts WHERE id = $1', [accountId],
  );
  if (!account) return null;
  const { rows: roles } = await db.query('SELECT role FROM account_roles WHERE account_id = $1 ORDER BY role', [accountId]);
  const { rows: reviews } = await db.query(
    `SELECT DISTINCT ON (kind) id, kind, status, file_name, reason, submitted_at, file_bytes IS NOT NULL AS has_document FROM verification_reviews
     WHERE account_id = $1 ORDER BY kind, submitted_at DESC, id DESC`, [accountId],
  );
  const { rows: outlets } = await db.query(
    'SELECT outlet_id FROM outlet_staff WHERE account_id = $1 ORDER BY outlet_id', [accountId],
  );
  const customer = reviews.find(({ kind }) => kind === 'customer');
  const courier = reviews.find(({ kind }) => kind === 'courier');
  const application = reviews.find(({ status }) => status === 'pending') ?? customer;
  const result = {
    id: account.id, name: account.name, phone: account.phone, email: account.email,
    affiliation: account.affiliation, emailVerified: account.email_verified,
    roles: roles.map(({ role }) => role), outletIds: outlets.map(({ outlet_id }) => outlet_id),
    outletId: outlets[0]?.outlet_id ?? null, appliedAt: application?.submitted_at.getTime(),
    verification: {
      customer: customer?.status ?? (account.affiliation === 'staff' ? 'approved' : 'none'),
      courier: courier?.status ?? 'none', idFileName: application?.file_name ?? null,
      rejectReason: courier?.reason ?? customer?.reason ?? null,
      customerRejectReason: customer?.reason ?? null,
      courierRejectReason: courier?.reason ?? null,
      documents: Object.fromEntries(reviews.map(({ kind, has_document }) => [kind, has_document])),
      applicationIds: Object.fromEntries(reviews.map(({ kind, id }) => [kind, id])),
    },
  };
  return result;
}

/** Centralize role approval so bulk views and individual actions use the same access decision. */
export function hasRole(account, role) {
  const member = account?.roles.includes(role);
  const approved = role === 'customer' || role === 'courier'
    ? account?.emailVerified && account.verification[role] === 'approved' : true;
  const allowed = Boolean(member && approved);
  return allowed;
}

/** Require an authenticated role and any separate approval that role depends on. */
export function requireRole(account, role) {
  if (!account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  if (!hasRole(account, role)) {
    throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this action.');
  }
}

/** Check the staff membership before reading or changing outlet-owned resources. */
export function requireOutlet(account, outletId) {
  requireRole(account, 'restaurant');
  if (!account.outletIds.includes(outletId)) {
    throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this outlet.');
  }
}

/** Read the opaque token from the session cookie and match its stored hash. */
export function identifyAccount(db) {
  return async (req, _res, next) => {
    const token = /(?:^|;\s*)otlobauc_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    req.sessionHash = token ? digest(token) : null;
    if (req.sessionHash) {
      const { rows: [session] } = await db.query(
        'SELECT account_id FROM sessions WHERE token_hash = $1 AND expires_at > now()', [req.sessionHash],
      );
      if (session) req.account = await readAccount(db, session.account_id);
    }
    next();
  };
}

/** Store the session hash before sending the opaque token to the browser. */
async function startSession(db, req, res, accountId, secure, expectedPasswordHash) {
  const token = randomBytes(32).toString('hex');
  await transaction(db, async (client) => {
    if (expectedPasswordHash) {
      const { rows: [account] } = await client.query('SELECT password_hash FROM accounts WHERE id=$1 FOR UPDATE', [accountId]);
      if (account?.password_hash !== expectedPasswordHash) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
      }
    }
    await client.query('DELETE FROM sessions WHERE token_hash = $1', [req.sessionHash]);
    await client.query(
      'INSERT INTO sessions VALUES ($1, $2, $3)', [digest(token), accountId, new Date(Date.now() + sessionAge)],
    );
  });
  res.cookie(cookieName, token, { httpOnly: true, sameSite: 'lax', secure, maxAge: sessionAge });
}

/** Validate a bounded upload using both its MIME declaration and file signature. */
function validateId(file) {
  const bytes = file?.buffer;
  const matches = bytes && {
    'image/jpeg': bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
    'image/png': bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
    'application/pdf': bytes.subarray(0, 5).toString() === '%PDF-',
  };
  if (!matches?.[file.mimetype] || !['image/jpeg', 'image/png', 'application/pdf'].includes(file.mimetype)) {
    throw new ApiError(400, 'INVALID_ID_FILE', 'Upload a JPG, PNG or PDF file.');
  }
}

/** Insert an immutable application submission. The review decision updates this row once. */
async function addApplication(db, accountId, kind, file) {
  validateId(file);
  const name = file.originalname.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200);
  await db.query(
    `INSERT INTO verification_reviews(id, account_id, kind, status, file_name, file_type, file_bytes)
     VALUES ($1,$2,$3,'pending',$4,$5,$6)`, [randomUUID(), accountId, kind, name, file.mimetype, file.buffer],
  );
}

/** Persist a single-use token and its delivery in the same transaction. */
async function queueAccountEmail(db, account, kind) {
  const token = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO account_tokens VALUES ($1,$2,$3, now() + interval '30 minutes')`,
    [digest(token), account.id, kind],
  );
  await db.query('INSERT INTO email_outbox(id, recipient, kind, token) VALUES ($1,$2,$3,$4)',
    [randomUUID(), account.email, kind, token]);
}

/** Validate registration and persist the account and its first private application. */
async function registerAccount(client, { body, file }) {
  const name = requiredText(body.name, 'name');
  const email = requiredText(body.email, 'email', 254).toLowerCase();
  const phone = requiredText(body.phone, 'phone number', 40);
  const password = requiredText(body.password, 'password', 128);
  const affiliation = requiredText(body.affiliation, 'affiliation');
  if (!['student', 'alumni', 'faculty'].includes(affiliation) ||
      emailError(email, { allowPersonal: affiliation === 'alumni' && body.noAucEmail === 'true' }) ||
      phoneError(phone) || password.length < 8 || password !== body.password || body.confirm !== password) {
    throw new ApiError(400, 'INVALID_REGISTRATION', 'Check your affiliation, email, phone, and password.');
  }
  const id = randomUUID();
  const hash = await hashPassword(password);
  await client.query(
    'INSERT INTO accounts(id,email,name,phone,affiliation,password_hash) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, email, name, phone, affiliation, hash],
  );
  await client.query("INSERT INTO account_roles VALUES ($1,'customer')", [id]);
  await addApplication(client, id, 'customer', file);
  if (body.courier === 'true') {
    if (affiliation !== 'student') throw new ApiError(400, 'INELIGIBLE', 'Courier applicants must be current AUC students.');
    await addApplication(client, id, 'courier', file);
  }
  await queueAccountEmail(client, { id, email }, 'verify');
  return id;
}

/** Consume a verification or recovery token once and revoke sessions after a password change. */
async function consumeAccountToken(db, kind, body) {
  const token = requiredText(body?.token, 'token', 64);
  const hash = digest(token);
  await transaction(db, async (client) => {
    // Lock the account before consuming tokens so concurrent recoveries cannot cross-revoke each other.
    await client.query(
      `SELECT a.id FROM accounts a JOIN account_tokens t ON t.account_id=a.id
       WHERE t.token_hash=$1 AND t.kind=$2 FOR UPDATE OF a`, [hash, kind],
    );
    const { rows: [record] } = await client.query(
      'DELETE FROM account_tokens WHERE token_hash=$1 AND kind=$2 AND expires_at>now() RETURNING account_id',
      [hash, kind],
    );
    if (!record) throw new ApiError(400, 'INVALID_TOKEN', 'This link has expired or is invalid.');
    if (kind === 'verify') {
      await client.query('UPDATE accounts SET email_verified=true WHERE id=$1', [record.account_id]);
    } else {
      const password = requiredText(body.password, 'password', 128);
      if (password.length < 8 || password !== body.password) {
        throw new ApiError(400, 'INVALID_PASSWORD', 'Use at least 8 characters with no edge whitespace.');
      }
      const hash = await hashPassword(password);
      await client.query('UPDATE accounts SET password_hash=$1 WHERE id=$2', [hash, record.account_id]);
      await client.query('DELETE FROM sessions WHERE account_id=$1', [record.account_id]);
      await client.query("DELETE FROM account_tokens WHERE account_id=$1 AND kind='recover'", [record.account_id]);
    }
  });
}

/** Apply exactly one authorized decision and grant the courier role only on approval. */
async function reviewApplication(client, reviewer, accountId, kind, { decision, reason, applicationId }) {
  requireRole(reviewer, 'admin');
  if (reviewer.id === accountId || !['customer', 'courier'].includes(kind) ||
      !['approved', 'rejected'].includes(decision)) {
    throw new ApiError(400, 'INVALID_REVIEW', 'Choose a valid application and decision.');
  }
  const note = decision === 'rejected' ? requiredText(reason, 'review reason', 500) : null;
  const submission = requiredText(applicationId, 'application ID');
  const result = await client.query(
    `UPDATE verification_reviews SET status=$1, reviewer_id=$2, reason=$3, reviewed_at=now()
     WHERE account_id=$4 AND kind=$5 AND id=$6 AND status='pending'`,
    [decision, reviewer.id, note, accountId, kind, submission],
  );
  if (!result.rowCount) throw new ApiError(409, 'ALREADY_REVIEWED', 'No pending application remains.');
  if (kind === 'courier' && decision === 'approved') {
    await client.query("INSERT INTO account_roles VALUES ($1,'courier') ON CONFLICT DO NOTHING", [accountId]);
  }
  await client.query(
    `INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
     VALUES($1,'review_application',$2,$3,'admin',$4,$5)`,
    [reviewer.id, submission, JSON.stringify({ accountId, kind, before: 'pending', after: decision }),
      note ?? 'Identity review', decision]);
  await requestNotification(client, { recipientId: accountId, kind: 'application_review',
    message: `Your ${kind} application was ${decision}.${note ? ` Reason: ${note}` : ''}`,
    eventKey: `application-review:${submission}`, at: new Date() });
}

/** Build the account API from its database and cookie configuration. */
export function accountsRouter(db, { secureCookies, authLimit }) {
  const router = Router();
  router.post('/auth/login', authLimit, async (req, res) => {
    const email = requiredText(req.body?.email, 'email', 254).toLowerCase();
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length > 128) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const { rows: [row] } = await db.query('SELECT id, password_hash FROM accounts WHERE email=$1', [email]);
    const [salt, expected] = (row?.password_hash ?? `${dummySalt}:${'00'.repeat(64)}`).split(':');
    const actual = (await hashPassword(password, salt)).split(':')[1];
    if (!timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex')) || !row) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    await startSession(db, req, res, row.id, secureCookies, row.password_hash);
    res.json({ user: await readAccount(db, row.id) });
  });
  router.post('/auth/register', authLimit, upload, async (req, res) => {
    const id = await transaction(db, (client) => registerAccount(client, req));
    await startSession(db, req, res, id, secureCookies);
    res.status(201).json({ user: await readAccount(db, id) });
  });
  router.post('/auth/logout', async (req, res) => {
    await db.query('DELETE FROM sessions WHERE token_hash=$1', [req.sessionHash ?? null]);
    res.clearCookie(cookieName, { httpOnly: true, sameSite: 'lax', secure: secureCookies }).json({});
  });
  for (const kind of ['verify', 'recover']) {
    router.post(`/auth/${kind}/request`, authLimit, async (req, res) => {
      const email = requiredText(req.body?.email, 'email', 254).toLowerCase();
      await transaction(db, async (client) => {
        const { rows: [account] } = await client.query('SELECT id, email, email_verified FROM accounts WHERE email=$1', [email]);
        if (account && (kind === 'recover' || !account.email_verified)) await queueAccountEmail(client, account, kind);
      });
      res.status(202).json({});
    });
    router.post(`/auth/${kind}`, authLimit, async (req, res) => {
      await consumeAccountToken(db, kind, req.body);
      res.json({});
    });
  }
  router.patch('/account', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const name = requiredText(req.body?.name, 'name');
    const phone = requiredText(req.body?.phone, 'phone number', 40);
    const error = phoneError(phone);
    if (error) throw new ApiError(400, 'INVALID_PHONE', error);
    await db.query('UPDATE accounts SET name=$1, phone=$2 WHERE id=$3', [name, phone, req.account.id]);
    res.json({});
  });
  router.post('/applications/:kind', authLimit, upload, async (req, res) => {
    const { kind } = req.params;
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    if (kind === 'courier') {
      requireRole(req.account, 'customer');
      if (req.account.affiliation !== 'student' || req.body.studentConfirmed !== 'true' ||
          req.account.verification.courier === 'approved') {
        throw new ApiError(403, 'INELIGIBLE', 'Courier applicants must be current AUC students.');
      }
    } else if (kind !== 'customer' || req.account.verification.customer !== 'rejected') {
      throw new ApiError(409, 'APPLICATION_NOT_ALLOWED', 'This application cannot be submitted.');
    }
    await addApplication(db, req.account.id, kind, req.file);
    res.status(201).json({});
  });
  router.post('/admin/applications/:accountId/:kind/review', async (req, res) => {
    await transaction(db, (client) => reviewApplication(
      client, req.account, req.params.accountId, req.params.kind, req.body ?? {},
    ));
    res.json({});
  });
  router.get('/admin/applications/:accountId/:kind/:applicationId/document', async (req, res) => {
    requireRole(req.account, 'admin');
    const { rows: [record] } = await db.query(
      'SELECT file_bytes FROM verification_reviews WHERE account_id=$1 AND kind=$2 AND id=$3',
      [req.params.accountId, req.params.kind, req.params.applicationId],
    );
    if (!record?.file_bytes) throw new ApiError(404, 'NOT_FOUND', 'No document is available.');
    res.attachment('identity-document').type('application/octet-stream').send(record.file_bytes);
  });
  return router;
}
