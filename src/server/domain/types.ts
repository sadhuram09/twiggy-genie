/**
 * Core catalogue and profile types. Pure data: no I/O, no HTTP, no LLM concepts.
 * Values mirror the official dataset vocabulary (verified in R01).
 */
export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'] as const;
export type City = (typeof CITIES)[number];

export const CUISINES = [
  'Biryani',
  'Chinese',
  'Desserts',
  'Healthy',
  'North Indian',
  'Seafood',
  'South Indian',
  'Street Food',
] as const;
export type Cuisine = (typeof CUISINES)[number];

export const VEG_TYPES = ['veg', 'egg', 'nonveg'] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

/** The seven allergen tokens recorded in the dataset; the only allergen facts we hold. */
export const ALLERGEN_TOKENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const;
export type AllergenToken = (typeof ALLERGEN_TOKENS)[number];

export interface GeoPoint {
  lat: number;
  lng: number;
}

/**
 * Catalogue restaurant as used by domain logic. Deliberately has NO description field:
 * raw descriptions are untrusted (8 contain prompt injections) and never leave the database.
 */
export interface Restaurant {
  readonly id: string;
  readonly name: string;
  readonly city: City;
  readonly cuisine: Cuisine;
  readonly location: GeoPoint;
  readonly rating: number;
  readonly priceBand: number;
  readonly isOpen: boolean;
  readonly openHours: string;
}

export interface Dish {
  readonly id: string;
  readonly restaurantId: string;
  readonly name: string;
  readonly vegType: VegType;
  readonly jainFriendly: boolean;
  readonly spiceLevel: number;
  /** Exactly as recorded (order preserved); compare as a set. */
  readonly allergens: readonly AllergenToken[];
  readonly pricePaise: number;
  readonly prepMinutes: number;
  readonly rating: number;
}

export const isCity = (value: unknown): value is City =>
  typeof value === 'string' && (CITIES as readonly string[]).includes(value);
export const isDiet = (value: unknown): value is Diet =>
  typeof value === 'string' && (DIETS as readonly string[]).includes(value);
export const isCuisine = (value: unknown): value is Cuisine =>
  typeof value === 'string' && (CUISINES as readonly string[]).includes(value);
export const isAllergenToken = (value: unknown): value is AllergenToken =>
  typeof value === 'string' && (ALLERGEN_TOKENS as readonly string[]).includes(value);
