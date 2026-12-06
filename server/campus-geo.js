/**
 * Campus geography for delivery fees and GPS checks.
 * The map in src/data/campus.js is schematic (x and y are 0–100). It is placed on a ~900 m square around
 * AUC New Cairo so phone GPS can be compared with destinations. Replace with surveyed coordinates when available.
 */
import { BUILDINGS, getBuilding, suggestDeliveryFee, walkingMinutes } from '../src/data/campus.js';

const NORTH_WEST = { lat: 30.0235, lng: 31.494 };
const SPAN = { lat: 0.0081, lng: 0.0094 };

export const MIN_FEE = 1000;
export const MAX_FEE = 50000;
export const AREA_RADIUS_METERS = 75;
export { BUILDINGS, getBuilding };

/** Convert a schematic map point to latitude and longitude. */
export function toGeo({ x, y }) {
  return { lat: NORTH_WEST.lat - (y / 100) * SPAN.lat, lng: NORTH_WEST.lng + (x / 100) * SPAN.lng };
}

export function toSchematic({ lat, lng }) {
  return {
    x: Math.max(0, Math.min(100, (lng - NORTH_WEST.lng) / SPAN.lng * 100)),
    y: Math.max(0, Math.min(100, (NORTH_WEST.lat - lat) / SPAN.lat * 100)),
  };
}

/** Great-circle distance in meters. */
export function distanceMeters(a, b) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** Whether a GPS point is inside the delivery destination area. */
export function insideArea(delivery, point) {
  const target = toGeo({ x: Number(delivery.pin_x), y: Number(delivery.pin_y) });
  return distanceMeters(target, point) <= AREA_RADIUS_METERS;
}

/** Walking minutes and the suggested fee (piastres) from an outlet's building to a map point. */
export function suggestion(outletBuildingId, pin) {
  const from = getBuilding(outletBuildingId) ?? getBuilding('campus-center');
  const minutes = walkingMinutes(from, pin);
  return { minutes, suggestedFee: suggestDeliveryFee(minutes) * 100 };
}
