import { z } from 'zod';

import {
  AllergenInputError,
  MAX_ALLERGEN_TERMS,
  normalizeAllergenTerm,
} from '../domain/allergens.js';
import { MAX_LINE_QUANTITY } from '../domain/safety.js';
import type { City, Diet } from '../domain/types.js';
import { CITIES } from '../domain/types.js';

/** Shared request-value parsers. All monetary inputs become exact integer paise. */

/** Largest accepted INR amount for budgets and limits (₹10,00,000). */
export const MAX_INR = 1_000_000;

/**
 * Converts a JSON number of rupees (at most two decimals) to integer paise without trusting
 * floating-point multiplication: the value must be finite, positive, ≤ MAX_INR and exactly
 * representable in whole paise (1999.99 → 199999; 10.001 is rejected).
 */
export function inrToPaise(value: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_INR) {
    return null;
  }
  const scaled = value * 100;
  const paise = Math.round(scaled);
  if (Math.abs(scaled - paise) > 1e-6 || paise <= 0) return null;
  return paise;
}

export const InrAmount = z
  .number({ error: 'must be a number of rupees' })
  .refine((v) => inrToPaise(v) !== null, {
    message: `must be a positive amount of at most ₹${MAX_INR.toLocaleString('en-IN')} with at most two decimals`,
  })
  .transform((v) => inrToPaise(v)!);

const CITY_ALIASES: Readonly<Record<string, City>> = {
  bengaluru: 'Bengaluru',
  bangalore: 'Bengaluru',
  chennai: 'Chennai',
  madras: 'Chennai',
  delhi: 'Delhi',
  'new delhi': 'Delhi',
  hyderabad: 'Hyderabad',
  mumbai: 'Mumbai',
  bombay: 'Mumbai',
  pune: 'Pune',
};

export const CityInput = z
  .string()
  .max(40)
  .transform((v, ctx) => {
    const city = CITY_ALIASES[v.trim().toLowerCase().replace(/\s+/g, ' ')];
    if (!city) {
      ctx.addIssue({ code: 'custom', message: `city must be one of ${CITIES.join(', ')}` });
      return z.NEVER;
    }
    return city;
  });

const DIET_ALIASES: Readonly<Record<string, Diet>> = {
  veg: 'veg',
  vegetarian: 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian',
  nonveg: 'nonveg',
  'non-veg': 'nonveg',
  non_veg: 'nonveg',
  'non veg': 'nonveg',
  'non-vegetarian': 'nonveg',
};

export const DietInput = z
  .string()
  .max(20)
  .transform((v, ctx) => {
    const diet = DIET_ALIASES[v.trim().toLowerCase()];
    if (!diet) {
      ctx.addIssue({
        code: 'custom',
        message: 'diet must be one of veg, jain, eggetarian, nonveg',
      });
      return z.NEVER;
    }
    return diet;
  });

/** Allergen terms: normalised, de-duplicated and kept (unknown terms are never dropped). */
export const AllergensInput = z
  .array(z.string().max(40), { error: 'allergens must be an array of strings' })
  .max(MAX_ALLERGEN_TERMS)
  .transform((list, ctx) => {
    const out = new Set<string>();
    for (const raw of list) {
      try {
        out.add(normalizeAllergenTerm(raw));
      } catch (error) {
        if (!(error instanceof AllergenInputError)) throw error;
        ctx.addIssue({ code: 'custom', message: error.message });
        return z.NEVER;
      }
    }
    return [...out].sort();
  });

export const DishId = z.string().regex(/^D[0-9]{4}$/, 'must be a dish id such as D0001');
export const RestaurantId = z.string().regex(/^R[0-9]{3}$/, 'must be a restaurant id such as R001');
export const OrderId = z.string().regex(/^ord_[A-Za-z0-9_-]{16,40}$/, 'must be an order id');
export const Quantity = z.number().int().min(0).max(MAX_LINE_QUANTITY);
