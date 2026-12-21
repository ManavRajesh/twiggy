export const EARTH_RADIUS_KM = 6371;
export const DELIVERY_SPEED_KMH = 25;
export const MIN_TRAVEL_MINUTES = 5;
export const TRAVEL_ROUNDING_MODE = "ceil" as const;

export interface Coordinates {
  lat: number;
  lng: number;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_KM * c;
}

export function computeTravelMinutes(
  from: Coordinates,
  to: Coordinates,
): number {
  const distanceKm = haversineDistanceKm(from, to);
  const rawMinutes = (distanceKm / DELIVERY_SPEED_KMH) * 60;
  return Math.max(MIN_TRAVEL_MINUTES, Math.ceil(rawMinutes));
}

export function computeDishEtaMinutes(
  prepMinutes: number,
  travelMinutes: number,
): number {
  return prepMinutes + travelMinutes;
}

export function computeCartEtaMinutes(
  items: Array<{ prepMinutes: number }>,
  travelMinutes: number,
): number {
  if (items.length === 0) {
    return 0;
  }
  const maxPrep = items.reduce(
    (max, item) => (item.prepMinutes > max ? item.prepMinutes : max),
    0,
  );
  return maxPrep + travelMinutes;
}
