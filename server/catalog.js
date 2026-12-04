/** Outlet menus, staff ownership, and server-authoritative purchase snapshots. */
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { defaultChoices, lineKey, MAX_QUANTITY, resolveLine } from '../src/domain/orders.js';
import { requireOutlet } from './accounts.js';
import { ApiError, requiredText, transaction } from './platform.js';

/** Load an outlet and its current menu without exposing staff memberships. */
export async function readOutlet(db, id) {
  const { rows: [outlet] } = await db.query('SELECT details FROM outlets WHERE id=$1', [id]);
  if (!outlet) throw new ApiError(404, 'OUTLET_NOT_FOUND', 'Outlet not found.');
  const { rows } = await db.query(
    'SELECT details FROM menu_items WHERE outlet_id=$1 AND NOT archived ORDER BY id', [id],
  );
  const result = { ...outlet.details, id, menu: rows.map(({ details }) => details) };
  return result;
}

/** Return the browsable catalog in one database snapshot. */
export async function listOutlets(db) {
  const { rows } = await db.query(
    `SELECT o.id, o.details, COALESCE((SELECT jsonb_agg(m.details ORDER BY m.id)
     FROM menu_items m WHERE m.outlet_id=o.id AND NOT m.archived), '[]') AS menu
     FROM outlets o ORDER BY o.id`,
  );
  const outlets = rows.map(({ id, details, menu }) => ({ ...details, id, menu }));
  return outlets;
}

/** Validate one single-outlet cart and return immutable item and option snapshots. */
export function snapshotCart(outlet, rawLines, walkIn = false) {
  if ((!outlet.open && !walkIn) || !Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 50) {
    throw new ApiError(400, 'INVALID_ORDER', 'Choose an open outlet and add at least one available item.');
  }
  const accepted = new Map();
  for (const raw of rawLines) {
    const item = outlet.menu.find(({ id }) => id === raw?.itemId);
    if (!item?.available || (raw.outletId !== undefined && raw.outletId !== outlet.id) ||
        !Number.isInteger(raw.qty) || raw.qty < 1 || raw.qty > MAX_QUANTITY) {
      throw new ApiError(400, 'INVALID_ORDER', 'Check item availability, outlet and quantity.');
    }
    const choices = raw.choices === undefined ? {} : raw.choices;
    if (!choices || typeof choices !== 'object' || Array.isArray(choices) ||
        Object.entries(choices).some(([group, value]) => !item.options?.some(
          (option) => option.id === group && option.choices.some(({ id }) => id === value),
        ))) {
      throw new ApiError(400, 'INVALID_OPTIONS', 'Choose valid menu options.');
    }
    const selected = { ...defaultChoices(item), ...choices };
    const key = lineKey({ itemId: item.id, choices: selected });
    const quantity = raw.qty + (accepted.get(key)?.qty ?? 0);
    if (quantity > MAX_QUANTITY) throw new ApiError(400, 'INVALID_ORDER', 'Item quantity exceeds the maximum.');
    const line = resolveLine(outlet, { itemId: item.id, qty: quantity, choices: selected });
    accepted.set(key, line);
  }
  const lines = Array.from(accepted.values());
  return lines;
}

/** Validate a price or preparation estimate, including the option adjustments. */
function decimal(value, minimum, maximum, field) {
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') {
    throw new ApiError(400, 'INVALID_MENU_ITEM', `Enter a valid ${field}.`);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < minimum || numeric > maximum ||
      Math.abs(numeric * 100 - Math.round(numeric * 100)) > 0.00001) {
    throw new ApiError(400, 'INVALID_MENU_ITEM', `Enter a valid ${field}.`);
  }
  return numeric;
}

/** Validate optional menu option groups without relying on the client editor. */
function menuOptions(groups = [], price, prepMinutes) {
  if (!Array.isArray(groups) || groups.length > 12) throw new ApiError(400, 'INVALID_OPTIONS', 'Invalid menu options.');
  const ids = new Set();
  let minimumPrice = price;
  let minimumPrep = prepMinutes;
  const result = groups.map((group) => {
    const id = requiredText(group?.id, 'option ID', 40);
    const name = requiredText(group?.name, 'option name', 80);
    if (ids.has(id) || !Array.isArray(group.choices) || !group.choices.length || group.choices.length > 20) {
      throw new ApiError(400, 'INVALID_OPTIONS', 'Invalid menu options.');
    }
    ids.add(id);
    const choiceIds = new Set();
    const choices = group.choices.map((choice) => {
      const choiceId = requiredText(choice?.id, 'choice ID', 40);
      if (choiceIds.has(choiceId)) throw new ApiError(400, 'INVALID_OPTIONS', 'Duplicate menu choice.');
      choiceIds.add(choiceId);
      return {
        id: choiceId, name: requiredText(choice.name, 'choice name', 80),
        priceDelta: decimal(choice.priceDelta ?? 0, -10000, 10000, 'option price'),
        prepDelta: decimal(choice.prepDelta ?? 0, -120, 120, 'option preparation time'),
      };
    });
    minimumPrice += Math.min(...choices.map(({ priceDelta }) => priceDelta));
    minimumPrep += Math.min(...choices.map(({ prepDelta }) => prepDelta));
    return { id, name, choices };
  });
  if (minimumPrice < 0 || minimumPrep <= 0) throw new ApiError(400, 'INVALID_OPTIONS', 'An option produces invalid terms.');
  return result;
}

/** Save a catalog item after serializing competing staff changes on its outlet. */
async function saveItem(db, outletId, itemId, body) {
  await db.query('SELECT id FROM outlets WHERE id=$1 FOR NO KEY UPDATE', [outletId]);
  const { rows: [current] } = await db.query(
    'SELECT details FROM menu_items WHERE outlet_id=$1 AND id=$2 AND NOT archived', [outletId, itemId],
  );
  if (itemId && !current) throw new ApiError(404, 'ITEM_NOT_FOUND', 'Menu item not found.');
  const patch = body ?? {};
  const base = { emoji: '🍽️', description: '', aliases: [], ...current?.details };
  const values = { ...base, ...patch };
  const id = itemId ?? randomUUID();
  const name = requiredText(values.name, 'item name');
  const price = decimal(values.price, 0, 10000, 'price');
  const prepMinutes = decimal(values.prepMinutes, 0.01, 120, 'preparation time');
  const options = values.options === undefined ? [] :
    patch.options === undefined ? base.options : menuOptions(values.options, price, prepMinutes);
  if (patch.options === undefined && options.length) menuOptions(options, price, prepMinutes);
  const item = {
    ...base, id, name, price, prepMinutes, options,
    category: requiredText(values.category || 'Other', 'category', 80),
    available: values.available !== false,
  };
  if (patch.available !== undefined && typeof patch.available !== 'boolean') {
    throw new ApiError(400, 'INVALID_MENU_ITEM', 'Availability must be true or false.');
  }
  await db.query(
    `INSERT INTO menu_items(outlet_id,id,details) VALUES ($1,$2,$3)
     ON CONFLICT(outlet_id,id) DO UPDATE SET details=excluded.details`, [outletId, id, item],
  );
  return item;
}

/** Assemble catalog read and authenticated staff CRUD routes. */
export function catalogRouter(db) {
  const router = Router();
  router.get('/outlets', async (_req, res) => res.json({ outlets: await listOutlets(db) }));
  router.get('/outlets/:id/menu', async (req, res) => res.json({ outlet: await readOutlet(db, req.params.id) }));
  router.post('/outlets/:id/menu', async (req, res) => {
    requireOutlet(req.account, req.params.id);
    const item = await transaction(db, (client) => saveItem(client, req.params.id, null, req.body));
    res.status(201).json({ item });
  });
  router.patch('/outlets/:id/menu/:itemId', async (req, res) => {
    requireOutlet(req.account, req.params.id);
    const item = await transaction(db, (client) => saveItem(client, req.params.id, req.params.itemId, req.body));
    res.json({ item });
  });
  router.delete('/outlets/:id/menu/:itemId', async (req, res) => {
    requireOutlet(req.account, req.params.id);
    const result = await transaction(db, async (client) => {
      await client.query('SELECT id FROM outlets WHERE id=$1 FOR NO KEY UPDATE', [req.params.id]);
      return client.query('UPDATE menu_items SET archived=true WHERE outlet_id=$1 AND id=$2 AND NOT archived',
        [req.params.id, req.params.itemId]);
    });
    if (!result.rowCount) throw new ApiError(404, 'ITEM_NOT_FOUND', 'Menu item not found.');
    res.status(204).end();
  });
  return router;
}
