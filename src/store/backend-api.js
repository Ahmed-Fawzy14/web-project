/** Connect the existing views to account-scoped data and commands from Express. */
import { getState, setState } from './store';

const root = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/$/, '') + '/api';
const emptyCart = { outletId: null, lines: [] };
let refreshVersion = 0;
let eventSource = null;
let eventAccount = null;

const id = (value) => encodeURIComponent(value);
const piastres = (egp) => Math.round(Number(egp) * 100);
const deliveryFor = (orderId) => getState().orders.find((order) => order.id === orderId)?.delivery;

function syncEvents(accountId) {
  if (eventAccount === accountId) return;
  eventSource?.close();
  eventSource = null;
  eventAccount = accountId;
  if (!accountId || typeof EventSource === 'undefined') return;
  eventSource = new EventSource(root + '/events', { withCredentials: true });
  eventSource.addEventListener('refresh', () => { void refreshWorkspace(); });
}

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
      ...data, ok: response.ok, status: response.status,
      code: response.ok ? data.code : data.error?.code, error: data.error?.message,
    };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/** Store only the current server view, retaining the local cart for the same account. */
function applyWorkspace({ user, users, orders, outlets, transactions, supportCases, notifications, paymentProvider }) {
  const previous = getState();
  const sameAccount = previous.session.userId === (user?.id ?? null);
  const activeRole = sameAccount && user?.roles.includes(previous.session.activeRole)
    ? previous.session.activeRole : user?.roles[0] ?? null;
  setState({
    ...previous, users, orders, outlets, transactions,
    supportCases: supportCases ?? [], notifications: notifications ?? [], now: Date.now(),
    paymentProvider: paymentProvider ?? previous.paymentProvider,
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
  if (version === refreshVersion && result.ok) syncEvents(result.user?.id ?? null);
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

/** Keep one key for a payment attempt so retrying a lost response cannot charge twice. */
async function paymentWrite(scope, path, data) {
  const storageKey = `otlobauc.payment.${scope}`;
  let key;
  try { key = sessionStorage.getItem(storageKey); } catch { /* Browser storage is optional. */ }
  key ||= crypto.randomUUID();
  try { sessionStorage.setItem(storageKey, key); } catch { /* Browser storage is optional. */ }
  const result = await write(path, 'POST', { ...data, idempotencyKey: key });
  if (result.payment?.checkoutUrl) {
    try { sessionStorage.setItem(`otlobauc.payment.checkout.${result.payment.id}`, storageKey); } catch { /* Optional. */ }
    window.location.assign(result.payment.checkoutUrl);
    return { ok: false };
  }
  if (result.payment?.state === 'pending') {
    return { ok: false, error: 'Payment is pending. Try again to check its status.' };
  }
  if (result.ok || result.payment?.state === 'failed') {
    try { sessionStorage.removeItem(storageKey); } catch { /* Optional. */ }
  }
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

/** Derive an outlet path from the signed-in staff member's scoped workspace. */
function staffPath() {
  const { users, session } = getState();
  const user = users.find(({ id }) => id === session.userId);
  return `/outlets/${encodeURIComponent(user?.outletId ?? '')}`;
}

/** Keep the same checkout key across network errors and an interrupted browser session. */
function checkoutKey(accountId, payload) {
  const key = crypto.randomUUID();
  try {
    const pending = JSON.parse(sessionStorage.getItem('otlobauc.checkout') ?? '[]');
    const intents = Array.isArray(pending) ? pending : [];
    const existing = intents.find((intent) => intent.accountId === accountId && intent.payload === payload);
    if (existing) return existing;
    const intent = { accountId, payload, key };
    sessionStorage.setItem('otlobauc.checkout', JSON.stringify([...intents, intent]));
  } catch {
    // The request can still succeed without browser storage.
  }
  return { accountId, payload, key };
}

/** Restore the selected method for an unresolved checkout after a reload. */
export function resumedPaymentMethod(cart, accountId) {
  try {
    const records = JSON.parse(sessionStorage.getItem('otlobauc.checkout') ?? '[]');
    for (const record of records) {
      if (record.accountId !== accountId) continue;
      const input = JSON.parse(record.payload);
      if (input.outletId === cart.outletId && JSON.stringify(input.lines) === JSON.stringify(cart.lines)) {
        return input.paymentMethod;
      }
    }
  } catch {
    // A fresh checkout can use the default method when storage is unavailable.
  }
  return 'card';
}

/** Update only the storage record that matches the current request. */
function saveCheckoutResult(intent, result) {
  try {
    const pending = JSON.parse(sessionStorage.getItem('otlobauc.checkout') ?? '[]');
    if (!Array.isArray(pending)) return;
    const terminal = ['paid', 'failed'].includes(result.payment?.state) || result.status === 400;
    const updated = pending.flatMap((record) => {
      if (record.key !== intent.key) return [record];
      return terminal ? [] : [{
        ...record, resetCart: intent.resetCart, checkoutId: result.payment?.id ?? intent.checkoutId,
      }];
    });
    sessionStorage.setItem('otlobauc.checkout', JSON.stringify(updated));
  } catch {
    // The in-flight operation still uses this generated key.
  }
}

/** Use the existing checkout command shape and clear the cart only on confirmed payment. */
async function placeCheckout(outletId, lines, method, resetCart) {
  const { session } = getState();
  const input = { outletId, lines, paymentMethod: method };
  const intent = checkoutKey(session.userId, JSON.stringify(input));
  const result = intent.checkoutId ? await request(`/checkouts/${intent.checkoutId}`) :
    await write('/orders', 'POST', { ...input, idempotencyKey: intent.key });
  if (result.code === 'PAYMENT_PENDING' && result.payment?.id) {
    saveCheckoutResult(intent, { status: 400 });
    window.location.hash = `/checkout?checkout=${encodeURIComponent(result.payment.id)}&returned=cancel`;
    return { ok: false };
  }
  saveCheckoutResult({ ...intent, resetCart }, result);
  if (result.ok && result.payment?.checkoutUrl) {
    window.location.assign(result.payment.checkoutUrl);
    return { ok: false };
  }
  if (result.payment?.state === 'pending') return { ok: false, error: 'Payment is pending. Submit the same cart to check its status.' };
  if (result.payment?.state === 'failed') return { ok: false, error: 'Payment was declined. Your cart is still available.' };
  if (!result.ok) return result;
  await refreshWorkspace();
  const current = getState();
  const sameCart = current.cart.outletId === outletId && current.cart.lines === lines;
  if (resetCart && sameCart && current.session.userId === session.userId) setState({ ...current, cart: emptyCart });
  return { ok: true, orderId: result.order.id };
}

/** Confirm a hosted return through the authenticated API and clear only the cart that was paid. */
export async function hostedCheckoutStatus(id, cancel = false) {
  const { session } = getState();
  const path = `/checkouts/${encodeURIComponent(id)}`;
  const result = await (cancel ? request(`${path}/cancel`, 'POST') : request(path));
  if (!result.ok || !['paid', 'failed'].includes(result.payment?.state)) return result;
  try {
    const storageKey = sessionStorage.getItem(`otlobauc.payment.checkout.${id}`);
    if (storageKey) {
      sessionStorage.removeItem(storageKey);
      sessionStorage.removeItem(`otlobauc.payment.checkout.${id}`);
    }
  } catch { /* Browser storage is optional. */ }
  try {
    const records = JSON.parse(sessionStorage.getItem('otlobauc.checkout') ?? '[]');
    const intent = records.find((record) => record.checkoutId === id && record.accountId === session.userId);
    if (intent) {
      saveCheckoutResult(intent, result);
      if (result.payment.state === 'paid' && intent.resetCart) {
        const current = getState();
        const input = JSON.parse(intent.payload);
        if (current.session.userId === session.userId && current.cart.outletId === input.outletId &&
            JSON.stringify(current.cart.lines) === JSON.stringify(input.lines)) {
          setState({ ...current, cart: emptyCart });
        }
      }
    }
  } catch {
    // The order still appears even if this browser has no saved checkout intent.
  }
  if (result.payment.state === 'paid') await refreshWorkspace();
  return result;
}

/** Clear account state immediately after the server revokes the session. */
async function logout() {
  const result = await request('/auth/logout', 'POST');
  if (result.ok) {
    refreshVersion += 1;
    const previous = getState();
    applyWorkspace({ user: null, users: [], orders: [], outlets: previous.outlets, transactions: [] });
    syncEvents(null);
  }
  return result;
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
  placeOrder({ method }) {
    const { cart } = getState();
    return placeCheckout(cart.outletId, cart.lines, method, true);
  },
  placeAssistantOrder(draft, method) {
    return placeCheckout(draft.outletId, draft.lines, method, false);
  },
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
  editOrder: async (orderId, lines, { method, refundDestination }) => {
    const result = await paymentWrite(`edit.${orderId}`, `/orders/${id(orderId)}/edit`, {
      lines, paymentMethod: method, refundDestination,
    });
    return result.ok ? { ...result, difference: (result.edit?.differencePiastres ?? 0) / 100 } : result;
  },
  cancelOrder: (orderId, destination) => write(`/orders/${id(orderId)}/cancel`, 'POST', { refundDestination: destination }),
  postDelivery: (orderId, address, fee) => write(`/orders/${id(orderId)}/delivery`, 'POST', {
    buildingId: address.buildingId, floor: address.floor, room: address.room,
    notes: address.directions ?? '', pin: address.pin, feePiastres: piastres(fee),
  }),
  raiseDeliveryFee: (orderId, fee) => write(`/deliveries/${id(deliveryFor(orderId)?.id)}/fee`, 'PATCH', { feePiastres: piastres(fee) }),
  collectMyself: (orderId) => write(`/deliveries/${id(deliveryFor(orderId)?.id)}/cancel`, 'POST', {
    scope: 'delivery', reason: 'Customer chose pickup', refundDestination: 'original',
  }),
  acceptJob: (orderId) => write(`/deliveries/${id(deliveryFor(orderId)?.id)}/accept`, 'POST', {}),
  submitCounteroffer: (orderId, amount) => write(`/deliveries/${id(deliveryFor(orderId)?.id)}/counteroffers`, 'POST', {
    amountPiastres: piastres(amount),
  }),
  acceptBid: (orderId, bidId, method = 'card') => paymentWrite(`offer.${bidId}`,
    `/deliveries/${id(deliveryFor(orderId)?.id)}/offers/${id(bidId)}/accept`,
    { paymentMethod: method }),
  declineBid: (orderId, bidId) => write(
    `/deliveries/${id(deliveryFor(orderId)?.id)}/offers/${id(bidId)}/decline`, 'POST', {}),
  customerCancelDelivery: (orderId, { scope, destination }) => write(
    `/deliveries/${id(deliveryFor(orderId)?.id)}/cancel`, 'POST',
    { scope, reason: 'Customer cancellation', confirmFee: true, refundDestination: destination }),
  courierCancelJob: (orderId) => write(
    `/deliveries/${id(deliveryFor(orderId)?.id)}/courier-cancel`, 'POST',
    { reason: 'Courier cannot complete this job' }),
  reopenDelivery: (orderId) => {
    const delivery = deliveryFor(orderId);
    return backendCommands.postDelivery(orderId, delivery.address, delivery.fee);
  },
  rateCourier: (orderId, rating) => write(
    `/deliveries/${id(deliveryFor(orderId)?.id)}/rating`, 'POST', { rating }),
  scanAtOutlet: (code) => write(`${staffPath()}/handoffs/scan`, 'POST', { code }),
  scanDeliveryCode: (orderId, code) => write(
    `/deliveries/${id(deliveryFor(orderId)?.id)}/dropoff`, 'POST', { code }),
  requestWithdrawal: async (amount) => {
    const result = await write('/wallet/withdrawals', 'POST',
      { amountPiastres: piastres(amount), idempotencyKey: crypto.randomUUID() });
    return result.ok ? { ...result, amount: Number(amount) } : result;
  },
  escalateToHuman: ({ reason, transcript, orderId, idempotencyKey }) => write(
    '/support/cases', 'POST', { reason, transcript, orderId, idempotencyKey }),
  resolveSupportCase: (caseId, { outcome, note, refundAmount }) => write(
    `/admin/support/cases/${id(caseId)}/resolve`, 'POST',
    { outcome, note, refundAmountPiastres: outcome === 'refund' ? piastres(refundAmount) : 0 }),
  markNotificationsRead: () => write('/notifications/read', 'POST', {}),
};

export const getHandoffCode = async (orderId, stage) => {
  const delivery = deliveryFor(orderId);
  const path = stage === 'customer_pickup' ? `/orders/${id(orderId)}/pickup-code` :
    stage === 'courier_pickup' ? `/deliveries/${id(delivery?.id)}/pickup-code` :
      `/deliveries/${id(delivery?.id)}/dropoff-code`;
  return request(path);
};

export async function loadAdminOperations() {
  const [problems, withdrawals, flags, actions] = await Promise.all([
    request('/admin/deliveries/problems'), request('/admin/withdrawals'),
    request('/admin/delivery-flags'), request('/admin/actions'),
  ]);
  const failure = [problems, withdrawals, flags, actions].find((result) => !result.ok);
  if (failure) return failure;
  return { ok: true, problems: problems.deliveries, withdrawals: withdrawals.withdrawals,
    flags: flags.flags, actions: actions.actions };
}

export const backendAssistantInterpret = (text, pendingText, confidence) =>
  request('/assistant/interpret', 'POST', { text, pendingText: pendingText ?? undefined, confidence });
export const backendSupportAnswer = (question, orderId) =>
  request('/support/answer', 'POST', { question, orderId });

export const prepareAssistantOrder = (draft, method) => request('/assistant/proposals', 'POST', {
  intent: 'place_order', parameters: { outletId: draft.outletId, lines: draft.lines, paymentMethod: method },
});
export const prepareAssistantCancel = (orderId, destination) => request('/assistant/proposals', 'POST', {
  intent: 'cancel_order', parameters: { orderId, refundDestination: destination },
});
export const discardAssistantProposal = (proposalId) =>
  request(`/assistant/proposals/${id(proposalId)}/discard`, 'POST', {});

/** Confirm exactly the proposal shown to the user, then invoke the ordinary domain API. */
export async function confirmAssistantProposal(proposalId) {
  const confirmed = await request(`/assistant/proposals/${id(proposalId)}/confirm`, 'POST', {});
  if (!confirmed.ok) return confirmed;
  const { path, method, body } = confirmed.command;
  const result = await write(path, method, body);
  if (result.payment?.checkoutUrl) {
    window.location.assign(result.payment.checkoutUrl);
    return { ok: false };
  }
  if (result.payment?.state === 'pending') {
    return { ok: false, error: 'Payment is pending. Check its status before trying again.' };
  }
  return result.order ? { ...result, orderId: result.order.id } : result;
}

export const resolveDeliveryProblem = (deliveryId, outcome, note) =>
  write(`/admin/deliveries/${id(deliveryId)}/resolve`, 'POST', { outcome, note });
export const decideWithdrawal = (withdrawalId, decision, detail) =>
  write(`/admin/withdrawals/${id(withdrawalId)}/${decision === 'paid' ? 'paid' : 'reject'}`,
    'POST', decision === 'paid' ? { reference: detail } : { reason: detail });
export const recordMissedPickup = (deliveryId, note) =>
  write(`/admin/deliveries/${id(deliveryId)}/missed-pickup`, 'POST', { note });
export const shareCourierLocation = (deliveryId, point) =>
  request(`/deliveries/${id(deliveryId)}/location`, 'POST', point);

export const applicationDocument = (id, kind, applicationId) =>
  `${root}/admin/applications/${encodeURIComponent(id)}/${kind}/${encodeURIComponent(applicationId)}/document`;

export const requestRecovery = (email) => request('/auth/recover/request', 'POST', { email });
export const requestVerification = (email) => request('/auth/verify/request', 'POST', { email });
export const confirmEmail = (token) => write('/auth/verify', 'POST', { token });
export const resetPassword = (token, password) => write('/auth/recover', 'POST', { token, password });
