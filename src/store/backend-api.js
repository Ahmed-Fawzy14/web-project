/** Connect the existing views to account-scoped data and commands from Express. */
import { getState, setState } from './store';

const root = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/$/, '') + '/api';
const emptyCart = { outletId: null, lines: [] };
let refreshVersion = 0;

/** Send a JSON or multipart request using the browser's authenticated session. */
async function request(path, method = 'GET', body) {
  const json = body !== undefined && !(body instanceof FormData);
  try {
    const response = await fetch(root + path, {
      method, credentials: 'include', signal: AbortSignal.timeout(10000),
      headers: json ? { 'Content-Type': 'application/json' } : undefined,
      body: json ? JSON.stringify(body) : body,
    });
    const data = response.status === 204 ? {} : await response.json();
    return {
      ...data, ok: response.ok, status: response.status, code: data.error?.code, error: data.error?.message,
    };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/** Store only the current server view, retaining the local cart for the same account. */
function applyWorkspace({ user, users, orders, outlets, transactions }) {
  const previous = getState();
  const sameAccount = previous.session.userId === (user?.id ?? null);
  const activeRole = sameAccount && user?.roles.includes(previous.session.activeRole)
    ? previous.session.activeRole : user?.roles[0] ?? null;
  setState({
    ...previous, users, orders, outlets, transactions, now: Date.now(),
    session: { userId: user?.id ?? null, activeRole },
    cart: sameAccount ? previous.cart : readSavedCart(user?.id),
    demo: { ...previous.demo, outletsMode: 'normal' },
  });
}

/** Restore only this account's cart after a browser refresh. */
function readSavedCart(accountId) {
  if (!accountId) return emptyCart;
  try {
    const saved = JSON.parse(sessionStorage.getItem('otlobauc.cart') ?? 'null');
    return saved?.accountId === accountId ? saved.cart : emptyCart;
  } catch {
    return emptyCart;
  }
}

/** Refresh after writes and on a timer while discarding out-of-order responses. */
export async function refreshWorkspace() {
  const version = ++refreshVersion;
  const result = await request('/workspace');
  if (version === refreshVersion && result.ok) applyWorkspace(result);
  if (version === refreshVersion && !result.ok && !getState().outlets.length) {
    const previous = getState();
    setState({ ...previous, demo: { ...previous.demo, outletsMode: 'error' } });
  }
  return result;
}

/** Apply a successful write and update the view without making a failed refresh a second write. */
async function write(path, method, data) {
  const result = await request(path, method, data);
  if (result.ok) await refreshWorkspace();
  return result;
}

/** Encode upload inputs without converting the selected File to JSON. */
function multipart(values) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && value !== undefined) form.set(key, value);
  }
  return form;
}

/** Clear account state immediately after the server revokes the session. */
async function logout() {
  const result = await request('/auth/logout', 'POST');
  if (result.ok) {
    refreshVersion += 1;
    const previous = getState();
    applyWorkspace({ user: null, users: [], orders: [], outlets: previous.outlets, transactions: [] });
  }
  return result;
}

/** Derive an outlet path from the signed-in staff member's scoped workspace. */
function staffPath() {
  const { users, session } = getState();
  const user = users.find(({ id }) => id === session.userId);
  return `/outlets/${encodeURIComponent(user?.outletId ?? '')}`;
}

export const backendCommands = {
  login: (email, password) => write('/auth/login', 'POST', { email, password }),
  logout,
  register: (values, { courier } = {}) => write('/auth/register', 'POST', multipart({ ...values, courier })),
  applyAsCourier: (values) => write('/applications/courier', 'POST', multipart(values)),
  resubmitId: (idFile) => write('/applications/customer', 'POST', multipart({ idFile })),
  updateProfile: (values) => write('/account', 'PATCH', values),
  reviewApplication: (id, kind, decision, reason, applicationId) =>
    write(`/admin/applications/${encodeURIComponent(id)}/${kind}/review`, 'POST', { decision, reason, applicationId }),
  markOrderReady: (id) => write(`${staffPath()}/queue/${encodeURIComponent(id)}/ready`, 'POST'),
  collectWalkIn: (id) => write(`${staffPath()}/queue/${encodeURIComponent(id)}/collected`, 'POST'),
  addWalkIn: (lines) => write(`${staffPath()}/walk-ins`, 'POST', { lines }),
  saveMenuItem: (id, values) => id
    ? write(`${staffPath()}/menu/${encodeURIComponent(id)}`, 'PATCH', values)
    : write(`${staffPath()}/menu`, 'POST', values),
  setItemAvailability: (id, available) => write(
    `${staffPath()}/menu/${encodeURIComponent(id)}`, 'PATCH', { available },
  ),
  setDemoControl: () => refreshWorkspace(),
};

export const applicationDocument = (id, kind, applicationId) =>
  `${root}/admin/applications/${encodeURIComponent(id)}/${kind}/${encodeURIComponent(applicationId)}/document`;

export const requestRecovery = (email) => request('/auth/recover/request', 'POST', { email });
export const requestVerification = (email) => request('/auth/verify/request', 'POST', { email });
export const confirmEmail = (token) => write('/auth/verify', 'POST', { token });
export const resetPassword = (token, password) => write('/auth/recover', 'POST', { token, password });
