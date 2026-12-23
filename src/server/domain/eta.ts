import type { GeoPoint } from './types.js';

/**
 * Simulated delivery ETA (R01 "central" model, decision D20).
 *
 *   distance_km    = haversine(restaurant, origin), mean Earth radius 6371.0088 km
 *   travel_minutes = distance_km × ROAD_FACTOR / SPEED_KMPH × 60
 *   eta_minutes    = ceil(prep_minutes + travel_minutes)          (whole minutes, rounded up)
 *
 * Assumptions: straight-line distance × 1.3 approximates road distance; 20 km/h average urban
 * speed; no traffic, time-of-day, batching or courier wait. When the user has no coordinates
 * the origin is the city's assumed centre (midpoint of that city's restaurant bounding box).
 * Results are estimates, never guarantees.
 */
export const ETA_MODEL = {
  speedKmph: 20,
  roadFactor: 1.3,
  earthRadiusKm: 6371.0088,
  description: 'prep_minutes + haversine_km × 1.3 ÷ 20 km/h, rounded up to whole minutes',
} as const;

export class EtaInputError extends Error {
  override readonly name = 'EtaInputError';
}

export function isValidGeoPoint(p: unknown): p is GeoPoint {
  if (typeof p !== 'object' || p === null) return false;
  const { lat, lng } = p as Record<string, unknown>;
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  if (!isValidGeoPoint(a) || !isValidGeoPoint(b)) throw new EtaInputError('invalid coordinates');
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * ETA_MODEL.earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

export type OriginBasis = 'profile_address' | 'city_centre_assumed';

export interface EtaEstimate {
  readonly etaMinutes: number;
  readonly prepMinutes: number;
  readonly travelMinutes: number;
  /** Straight-line distance, rounded to 2 decimals for display only. */
  readonly distanceKm: number;
  readonly basis: OriginBasis;
}

// Guards ceil() against binary floating-point noise (e.g. 43.000000000001 → 43).
const EPSILON = 1e-9;

export function estimateEta(input: {
  prepMinutes: number;
  restaurant: GeoPoint;
  origin: GeoPoint;
  basis: OriginBasis;
}): EtaEstimate {
  const { prepMinutes, restaurant, origin, basis } = input;
  if (!Number.isInteger(prepMinutes) || prepMinutes < 0) {
    throw new EtaInputError('prep minutes must be a non-negative integer');
  }
  const km = haversineKm(restaurant, origin);
  const travel = (km * ETA_MODEL.roadFactor * 60) / ETA_MODEL.speedKmph;
  return {
    etaMinutes: Math.max(0, Math.ceil(prepMinutes + travel - EPSILON)),
    prepMinutes,
    // max(0, …) also normalises -0 (ceil of a tiny negative) to 0.
    travelMinutes: Math.max(0, Math.ceil(travel - EPSILON)),
    distanceKm: Math.round(km * 100) / 100,
    basis,
  };
}

/** Midpoint of the bounding box of a set of points (assumed city centre). */
export function boundingBoxCentre(points: readonly GeoPoint[]): GeoPoint {
  if (points.length === 0) throw new EtaInputError('no points');
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of points) {
    if (!isValidGeoPoint(p)) throw new EtaInputError('invalid coordinates');
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLng = Math.max(maxLng, p.lng);
  }
  return { lat: (minLat + maxLat) / 2, lng: (minLng + maxLng) / 2 };
}
