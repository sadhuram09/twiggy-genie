import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { canonicalJson, sha256 } from '../auth/crypto.js';
import { addresses, profiles, restaurants, userAllergens } from '../db/schema.js';
import {
  MAX_ALLERGEN_TERMS,
  normalizeAllergens,
  normalizeAllergenTerm,
} from '../domain/allergens.js';
import { haversineKm, isValidGeoPoint } from '../domain/eta.js';
import { paiseToInr } from './money-dto.js';
import type { ShopperProfile } from '../domain/safety.js';
import type { City, Diet, GeoPoint } from '../domain/types.js';
import type { CommerceDeps, Exec, Tx } from './context.js';
import { invalidateCheckout, withTx } from './context.js';
import { DomainError } from './errors.js';
import { AllergensInput, CityInput, DietInput, InrAmount } from './inputs.js';

/**
 * Profiles and delivery addresses. Changes happen only through authenticated, user-facing
 * operations (session tokens; enforced by the routes) and are never exposed as MCP tools.
 * Every change bumps the profile version and invalidates outstanding confirmations and
 * approval challenges in the same transaction.
 */

const DIET_STRICTNESS: Readonly<Record<Diet, number>> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

/** Where a delivery goes, frozen into confirmations and orders. */
export interface AddressSnapshot {
  readonly basis: 'profile_address' | 'city_centre_assumed';
  readonly address_id: string | null;
  readonly label: string;
  readonly line1: string | null;
  readonly city: City;
  readonly lat: number;
  readonly lng: number;
  /** True when no real address exists (evaluation users, or no saved address). */
  readonly simulated: boolean;
}

export interface ShopperState {
  readonly userId: string;
  readonly profile: ShopperProfile;
  readonly version: number;
  readonly allergenTerms: readonly string[];
  readonly address: AddressSnapshot;
  /** Suggestions may use this user's own delivered orders (M7A; user can turn it off). */
  readonly useOrderHistory: boolean;
}

/** Maximum distance from the assumed city centre for a saved address (delivery area). */
export const DELIVERY_RADIUS_KM = 40;

/** Midpoint of the bounding box of the city's restaurants (same rule as the catalogue). */
export async function cityCentre(exec: Exec, city: City): Promise<GeoPoint> {
  const [row] = await exec
    .select({
      lat: sql<number>`(min(${restaurants.lat}) + max(${restaurants.lat})) / 2`,
      lng: sql<number>`(min(${restaurants.lng}) + max(${restaurants.lng})) / 2`,
    })
    .from(restaurants)
    .where(eq(restaurants.city, city));
  const point = { lat: Number(row?.lat), lng: Number(row?.lng) };
  if (!isValidGeoPoint(point)) {
    throw new DomainError('SERVICE_UNAVAILABLE', 'The catalogue is not loaded for this city yet');
  }
  return point;
}

export function addressHash(a: AddressSnapshot): Buffer {
  return sha256(canonicalJson(a));
}

/**
 * Loads the caller's trusted profile, allergens and delivery address. `lock` takes a row lock
 * on the profile so concurrent profile edits serialise with checkout.
 */
export async function loadShopper(
  exec: Exec,
  userId: string,
  lock: 'share' | 'update' | null,
): Promise<ShopperState> {
  const q = exec.select().from(profiles).where(eq(profiles.userId, userId));
  const [p] = lock ? await q.for(lock) : await q;
  if (!p) throw new DomainError('NOT_FOUND', 'Profile not found');
  const terms = (
    await exec
      .select({ term: userAllergens.term })
      .from(userAllergens)
      .where(eq(userAllergens.userId, userId))
      .orderBy(asc(userAllergens.term))
  ).map((r) => r.term);
  const [addr] = await exec
    .select()
    .from(addresses)
    .where(and(eq(addresses.userId, userId), eq(addresses.isDefault, true)));

  const city = p.city;
  let address: AddressSnapshot;
  if (addr && addr.city === city && addr.lat !== null && addr.lng !== null) {
    const simulated = addr.source === 'simulated';
    address = {
      basis: simulated ? 'city_centre_assumed' : 'profile_address',
      address_id: addr.id,
      label: addr.label,
      line1: addr.line1,
      city,
      lat: addr.lat,
      lng: addr.lng,
      simulated,
    };
  } else if (addr && addr.city === city) {
    // A1-11: a saved address without coordinates is still the delivery address (its label and
    // text are kept); only the delivery-time estimate uses the assumed city centre.
    const centre = await cityCentre(exec, city);
    address = {
      basis: 'city_centre_assumed',
      address_id: addr.id,
      label: addr.label,
      line1: addr.line1,
      city,
      lat: centre.lat,
      lng: centre.lng,
      simulated: true,
    };
  } else {
    const centre = await cityCentre(exec, city);
    address = {
      basis: 'city_centre_assumed',
      address_id: null,
      label: `Assumed centre of ${city} (no delivery address saved)`,
      line1: null,
      city,
      lat: centre.lat,
      lng: centre.lng,
      simulated: true,
    };
  }
  return {
    userId,
    version: p.version,
    allergenTerms: terms,
    address,
    useOrderHistory: p.useOrderHistory,
    profile: {
      diet: p.diet,
      city,
      allergens: normalizeAllergens(terms),
      defaultBudgetPaise: p.defaultBudgetPaise,
    },
  };
}

/** Creates the profile (and, for evaluation users, the simulated address) for a new user. */
export async function createProfileRows(
  tx: Tx,
  userId: string,
  input: { diet: Diet; city: City; allergens: readonly string[]; budgetPaise: number | null },
  opts: { simulatedAddress: boolean; now: Date },
): Promise<void> {
  await tx.insert(profiles).values({
    userId,
    diet: input.diet,
    city: input.city,
    defaultBudgetPaise: input.budgetPaise,
    createdAt: opts.now,
    updatedAt: opts.now,
  });
  if (input.allergens.length > 0) {
    await tx
      .insert(userAllergens)
      .values(input.allergens.map((term) => ({ userId, term, createdAt: opts.now })));
  }
  if (opts.simulatedAddress) {
    const centre = await cityCentre(tx, input.city);
    await tx.insert(addresses).values({
      userId,
      label: 'Simulated location',
      line1: `Assumed centre of ${input.city} (simulated; no address was supplied)`,
      city: input.city,
      lat: centre.lat,
      lng: centre.lng,
      source: 'simulated',
      isDefault: true,
      createdAt: opts.now,
      updatedAt: opts.now,
    });
  }
}

export const ProfilePatchSchema = z
  .object({
    diet: DietInput.optional(),
    city: CityInput.optional(),
    allergens: AllergensInput.optional(),
    default_budget_inr: InrAmount.nullable().optional(),
    use_order_history: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'nothing to update' });

const Coordinate = z.number().finite();
export const AddressInputSchema = z
  .object({
    label: z.string().trim().min(1).max(40),
    line1: z.string().trim().min(1).max(200),
    city: CityInput,
    lat: Coordinate.min(-90).max(90).optional(),
    lng: Coordinate.min(-180).max(180).optional(),
    make_default: z.boolean().default(true),
  })
  .strict()
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), {
    message: 'lat and lng must be given together',
  });

export interface AddressDto {
  id: string;
  label: string;
  line1: string;
  city: string;
  lat: number | null;
  lng: number | null;
  is_default: boolean;
  simulated: boolean;
}

export interface ProfileDto {
  diet: Diet;
  city: City;
  allergens: string[];
  recorded_allergen_tokens: string[];
  unverifiable_allergens: string[];
  default_budget_inr: number | null;
  /** Whether suggestions may use the user's own delivered orders. */
  use_order_history: boolean;
  version: number;
  delivery: { address_basis: AddressSnapshot['basis']; address_label: string; simulated: boolean };
  addresses: AddressDto[];
}

export class ProfileService {
  constructor(private readonly deps: CommerceDeps) {}

  async getProfile(userId: string): Promise<ProfileDto> {
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    return this.#toDto(this.deps.db.orm, shopper);
  }

  async updateProfile(
    userId: string,
    patch: z.output<typeof ProfilePatchSchema>,
  ): Promise<ProfileDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      await loadShopper(tx, userId, 'update');
      await tx
        .update(profiles)
        .set({
          ...(patch.diet ? { diet: patch.diet } : {}),
          ...(patch.city ? { city: patch.city } : {}),
          ...(patch.default_budget_inr !== undefined
            ? { defaultBudgetPaise: patch.default_budget_inr }
            : {}),
          ...(patch.use_order_history !== undefined
            ? { useOrderHistory: patch.use_order_history }
            : {}),
          version: sql`${profiles.version} + 1`,
          updatedAt: now,
        })
        .where(eq(profiles.userId, userId));
      if (patch.allergens) {
        await tx.delete(userAllergens).where(eq(userAllergens.userId, userId));
        if (patch.allergens.length > 0) {
          await tx
            .insert(userAllergens)
            .values(patch.allergens.map((term) => ({ userId, term, createdAt: now })));
        }
      }
      await invalidateCheckout(tx, userId, now);
      return this.#toDto(tx, await loadShopper(tx, userId, null));
    });
  }

  /**
   * Adds allergens and a stricter diet the user explicitly confirmed in Genie (A1 closure). It
   * only ever tightens: existing allergens are kept and a looser diet is never written. Same
   * transaction rules as `updateProfile` (version bump, outstanding checkouts invalidated).
   */
  async addRestrictions(
    userId: string,
    add: { allergens: readonly string[]; diet: 'eggetarian' | 'veg' | 'jain' | null },
  ): Promise<ProfileDto> {
    const now = this.deps.clock();
    const terms = [...new Set(add.allergens.map((a) => normalizeAllergenTerm(a)))];
    return withTx(this.deps.db, async (tx) => {
      const shopper = await loadShopper(tx, userId, 'update');
      const missing = terms.filter((t) => !shopper.allergenTerms.includes(t));
      if (shopper.allergenTerms.length + missing.length > MAX_ALLERGEN_TERMS) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `A profile can hold at most ${MAX_ALLERGEN_TERMS} allergens`,
        );
      }
      const diet =
        add.diet && DIET_STRICTNESS[add.diet] > DIET_STRICTNESS[shopper.profile.diet]
          ? add.diet
          : null;
      if (missing.length === 0 && !diet) return this.#toDto(tx, shopper);
      if (missing.length > 0) {
        await tx
          .insert(userAllergens)
          .values(missing.map((term) => ({ userId, term, createdAt: now })))
          .onConflictDoNothing();
      }
      await tx
        .update(profiles)
        .set({ ...(diet ? { diet } : {}), version: sql`${profiles.version} + 1`, updatedAt: now })
        .where(eq(profiles.userId, userId));
      await invalidateCheckout(tx, userId, now);
      return this.#toDto(tx, await loadShopper(tx, userId, null));
    });
  }

  async addAddress(
    userId: string,
    input: z.output<typeof AddressInputSchema>,
  ): Promise<ProfileDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const shopper = await this.#lockForAddressChange(tx, userId, now);
      await this.#assertDeliverable(tx, shopper, input);
      if (input.make_default) await this.#clearDefault(tx, userId);
      await tx.insert(addresses).values({
        userId,
        label: input.label,
        line1: input.line1,
        city: input.city,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        source: 'user',
        isDefault: input.make_default,
        createdAt: now,
        updatedAt: now,
      });
      return this.#toDto(tx, await loadShopper(tx, userId, null));
    });
  }

  async updateAddress(
    userId: string,
    id: string,
    input: z.output<typeof AddressInputSchema>,
  ): Promise<ProfileDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const shopper = await this.#lockForAddressChange(tx, userId, now);
      await this.#ownAddress(tx, userId, id);
      await this.#assertDeliverable(tx, shopper, input);
      if (input.make_default) await this.#clearDefault(tx, userId);
      await tx
        .update(addresses)
        .set({
          label: input.label,
          line1: input.line1,
          city: input.city,
          lat: input.lat ?? null,
          lng: input.lng ?? null,
          source: 'user',
          isDefault: input.make_default,
          updatedAt: now,
        })
        .where(and(eq(addresses.id, id), eq(addresses.userId, userId)));
      return this.#toDto(tx, await loadShopper(tx, userId, null));
    });
  }

  async deleteAddress(userId: string, id: string): Promise<ProfileDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      await this.#lockForAddressChange(tx, userId, now);
      await this.#ownAddress(tx, userId, id);
      await tx.delete(addresses).where(and(eq(addresses.id, id), eq(addresses.userId, userId)));
      return this.#toDto(tx, await loadShopper(tx, userId, null));
    });
  }

  async #lockForAddressChange(tx: Tx, userId: string, now: Date): Promise<ShopperState> {
    const shopper = await loadShopper(tx, userId, 'update');
    await tx
      .update(profiles)
      .set({ version: sql`${profiles.version} + 1`, updatedAt: now })
      .where(eq(profiles.userId, userId));
    await invalidateCheckout(tx, userId, now);
    return shopper;
  }

  async #ownAddress(tx: Tx, userId: string, id: string): Promise<void> {
    if (!z.uuid().safeParse(id).success) throw new DomainError('NOT_FOUND', 'Address not found');
    const [row] = await tx
      .select({ id: addresses.id })
      .from(addresses)
      .where(and(eq(addresses.id, id), eq(addresses.userId, userId)));
    if (!row) throw new DomainError('NOT_FOUND', 'Address not found');
  }

  async #clearDefault(tx: Tx, userId: string): Promise<void> {
    await tx
      .update(addresses)
      .set({ isDefault: false })
      .where(and(eq(addresses.userId, userId), eq(addresses.isDefault, true)));
  }

  async #assertDeliverable(
    tx: Tx,
    shopper: ShopperState,
    input: { city: City; lat?: number | undefined; lng?: number | undefined },
  ): Promise<void> {
    if (input.city !== shopper.profile.city) {
      throw new DomainError(
        'OUT_OF_DELIVERY_AREA',
        `Your delivery city is ${shopper.profile.city}; change your profile city before adding an address in ${input.city}`,
      );
    }
    if (input.lat !== undefined && input.lng !== undefined) {
      const centre = await cityCentre(tx, input.city);
      if (haversineKm(centre, { lat: input.lat, lng: input.lng }) > DELIVERY_RADIUS_KM) {
        throw new DomainError(
          'OUT_OF_DELIVERY_AREA',
          `Those coordinates are more than ${DELIVERY_RADIUS_KM} km from ${input.city}`,
        );
      }
    }
  }

  async #toDto(exec: Exec, s: ShopperState): Promise<ProfileDto> {
    const rows = await exec
      .select()
      .from(addresses)
      .where(eq(addresses.userId, s.userId))
      .orderBy(asc(addresses.createdAt), asc(addresses.id));
    return {
      diet: s.profile.diet,
      city: s.profile.city,
      allergens: [...s.allergenTerms],
      recorded_allergen_tokens: [...s.profile.allergens.tracked],
      unverifiable_allergens: s.profile.allergens.untracked.map((u) => u.term),
      default_budget_inr:
        s.profile.defaultBudgetPaise === null ? null : paiseToInr(s.profile.defaultBudgetPaise),
      use_order_history: s.useOrderHistory,
      version: s.version,
      delivery: {
        address_basis: s.address.basis,
        address_label: s.address.label,
        simulated: s.address.simulated,
      },
      addresses: rows.map((a) => ({
        id: a.id,
        label: a.label,
        line1: a.line1,
        city: a.city,
        lat: a.lat,
        lng: a.lng,
        is_default: a.isDefault,
        simulated: a.source === 'simulated',
      })),
    };
  }
}
