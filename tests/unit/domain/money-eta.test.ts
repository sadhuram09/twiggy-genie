import { describe, expect, it } from 'vitest';

import {
  ETA_MODEL,
  EtaInputError,
  boundingBoxCentre,
  estimateEta,
  haversineKm,
  isValidGeoPoint,
} from '../../../src/server/domain/eta.js';
import {
  MoneyError,
  formatInr,
  paiseToWholeRupees,
  parseRupeesToPaise,
  rupeesToPaise,
  sumLines,
} from '../../../src/server/domain/money.js';

describe('money (integer paise)', () => {
  it('converts and parses exactly, without floating point', () => {
    expect(rupeesToPaise(343)).toBe(34_300);
    expect(parseRupeesToPaise('1999.99')).toBe(199_999);
    expect(parseRupeesToPaise('2000')).toBe(200_000);
    expect(parseRupeesToPaise('2000.01')).toBe(200_001);
    expect(parseRupeesToPaise('0.1')).toBe(10);
  });

  it('rejects negative, fractional-paise and malformed amounts', () => {
    expect(() => rupeesToPaise(-1)).toThrow(MoneyError);
    expect(() => rupeesToPaise(1.5)).toThrow(MoneyError);
    expect(() => parseRupeesToPaise('1.234')).toThrow(MoneyError);
    expect(() => parseRupeesToPaise('-5')).toThrow(MoneyError);
    expect(() => parseRupeesToPaise('1e3')).toThrow(MoneyError);
  });

  it('sums line totals exactly', () => {
    // 0.1 + 0.2 style drift cannot occur on integers.
    expect(
      sumLines([
        { unitPaise: 10, quantity: 3 },
        { unitPaise: 20, quantity: 1 },
      ]),
    ).toBe(50);
    expect(sumLines([{ unitPaise: 34_300, quantity: 6 }])).toBe(205_800);
    expect(() => sumLines([{ unitPaise: -1, quantity: 1 }])).toThrow(MoneyError);
    expect(() => sumLines([{ unitPaise: 100, quantity: 1.5 }])).toThrow(MoneyError);
  });

  it('formats for display and refuses lossy whole-rupee conversion', () => {
    expect(formatInr(205_800)).toBe('₹2,058');
    expect(formatInr(199_999)).toBe('₹1,999.99');
    expect(paiseToWholeRupees(40_000)).toBe(400);
    expect(() => paiseToWholeRupees(40_050)).toThrow(MoneyError);
  });
});

describe('ETA model', () => {
  const origin = { lat: 12.9715, lng: 77.5877 };

  it('is prep time alone at zero distance', () => {
    const e = estimateEta({
      prepMinutes: 17,
      restaurant: origin,
      origin,
      basis: 'profile_address',
    });
    expect(e).toMatchObject({ etaMinutes: 17, travelMinutes: 0, distanceKm: 0 });
  });

  it('uses the documented formula on a known distance (1° of latitude)', () => {
    const a = { lat: 12, lng: 77 };
    const b = { lat: 13, lng: 77 };
    const km = haversineKm(a, b);
    expect(km).toBeCloseTo((2 * Math.PI * ETA_MODEL.earthRadiusKm) / 360, 6); // ≈ 111.195 km
    const e = estimateEta({ prepMinutes: 10, restaurant: a, origin: b, basis: 'profile_address' });
    // 111.195 × 1.3 ÷ 20 × 60 = 433.66 → 444 with 10 min prep, rounded up.
    expect(e.etaMinutes).toBe(Math.ceil(10 + (km * 1.3 * 60) / 20));
    expect(e.etaMinutes).toBe(444);
  });

  it('rounds partial minutes up', () => {
    const e = estimateEta({
      prepMinutes: 10,
      restaurant: { lat: 12.9715, lng: 77.5877 },
      origin: { lat: 12.9724, lng: 77.5877 }, // ≈ 0.1 km → 0.39 min travel
      basis: 'profile_address',
    });
    expect(e.etaMinutes).toBe(11);
  });

  it('accepts boundary coordinates and rejects invalid ones', () => {
    expect(isValidGeoPoint({ lat: 90, lng: 180 })).toBe(true);
    expect(isValidGeoPoint({ lat: -90, lng: -180 })).toBe(true);
    expect(isValidGeoPoint({ lat: 90.0001, lng: 0 })).toBe(false);
    expect(isValidGeoPoint({ lat: 0, lng: -180.0001 })).toBe(false);
    expect(isValidGeoPoint({ lat: Number.NaN, lng: 0 })).toBe(false);
    expect(isValidGeoPoint({ lat: '12', lng: 77 })).toBe(false);
    expect(isValidGeoPoint(null)).toBe(false);
    expect(() =>
      estimateEta({
        prepMinutes: 10,
        restaurant: { lat: 91, lng: 0 },
        origin,
        basis: 'profile_address',
      }),
    ).toThrow(EtaInputError);
    expect(() =>
      estimateEta({ prepMinutes: -1, restaurant: origin, origin, basis: 'profile_address' }),
    ).toThrow(EtaInputError);
  });

  it('computes an assumed city centre as the bounding-box midpoint', () => {
    expect(
      boundingBoxCentre([
        { lat: 10, lng: 70 },
        { lat: 12, lng: 74 },
        { lat: 11, lng: 71 },
      ]),
    ).toEqual({
      lat: 11,
      lng: 72,
    });
    expect(() => boundingBoxCentre([])).toThrow(EtaInputError);
  });
});
