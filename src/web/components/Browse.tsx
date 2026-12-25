import type { FormEvent } from 'react';
import { useCallback, useEffect, useState } from 'react';

import type { DishCard } from '../../shared/genie-events';
import type { Cart, Profile } from '../lib/api';
import { ALLERGENS, ApiError, api } from '../lib/api';
import { allergenLabel } from '../lib/format';
import { DishGrid } from './Chat';
import { Button, Icon, Notice } from './ui';

/**
 * Manual browsing (M7A): deterministic catalogue search through the same REST search, cart and
 * checkout services that Genie's MCP tools use. No language model is involved, so it keeps
 * working when every AI provider is unavailable. Hard rules (profile city, diet, allergens,
 * open restaurants, spending limit) are enforced by the server; filters here only narrow.
 */

const CUISINES = [
  'Biryani',
  'Chinese',
  'Desserts',
  'Healthy',
  'North Indian',
  'Seafood',
  'South Indian',
  'Street Food',
] as const;

interface DishDto {
  id: string;
  name: string;
  price_inr: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  recorded_allergens: string[];
  rating: number;
  eta_minutes: number | null;
}
interface RestaurantDto {
  id: string;
  name: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
}
interface SearchResult {
  results: { restaurant: RestaurantDto; matching_dishes: DishDto[] }[];
  empty_reason: {
    code: string;
    blocking_filters: string[];
    relaxation_options: { filter: string; would_match_restaurants: number }[];
  } | null;
  notices: string[];
}
interface Suggested {
  dish: DishDto;
  restaurant: RestaurantDto;
  reason: string;
}
interface Suggestions {
  time: {
    slot: string;
    label: string;
    local_time: string;
    basis: string;
    dishes: Suggested[];
    note: string | null;
  };
  history: {
    enabled: boolean;
    delivered_orders: number;
    top_cuisines: { cuisine: string; orders: number }[];
    spice: { average: number; lines: number } | null;
    suggestions: Suggested[];
    excluded: number;
  };
}

type Sort = 'relevance' | 'price' | 'rating' | 'eta';

export interface Filters {
  query: string;
  cuisine: string;
  maxPrice: string;
  spiceMax: string;
  maxEta: string;
  diet: string;
  exclude: string[];
  sort: Sort;
}
const NO_FILTERS: Filters = {
  query: '',
  cuisine: '',
  maxPrice: '',
  spiceMax: '',
  maxEta: '',
  diet: '',
  exclude: [],
  sort: 'relevance',
};

/** Builds the search body; empty fields are omitted (they never loosen a profile rule). */
export function searchBody(f: Filters): Record<string, unknown> {
  const num = (v: string) => (v.trim() && Number(v) > 0 ? Math.floor(Number(v)) : undefined);
  const body: Record<string, unknown> = { sort: f.sort, limit: 10, dishes_per_restaurant: 5 };
  if (f.query.trim()) body['query'] = f.query.trim().slice(0, 100);
  if (f.cuisine) body['cuisine'] = f.cuisine;
  const price = num(f.maxPrice);
  if (price) body['max_price_inr'] = Math.min(price, 100_000);
  const eta = num(f.maxEta);
  if (eta) body['max_eta_minutes'] = Math.min(eta, 240);
  if (f.spiceMax !== '') body['spice_max'] = Number(f.spiceMax);
  if (f.diet) body['diet_filter'] = f.diet;
  if (f.exclude.length) body['exclude_allergens'] = f.exclude;
  return body;
}

const toCard = (d: DishDto, r: RestaurantDto): DishCard => ({
  dish_id: d.id,
  name: d.name,
  restaurant: {
    id: r.id,
    name: r.name,
    cuisine: r.cuisine,
    rating: r.rating,
    is_open: r.is_open,
  },
  price_inr: d.price_inr,
  rating: d.rating,
  veg_type: d.veg_type,
  jain_friendly: d.jain_friendly,
  spice_level: d.spice_level,
  recorded_allergens: d.recorded_allergens,
  eta_minutes: d.eta_minutes,
});

/** Flattens restaurant groups into one list, in the order the user asked for. */
export function flatten(r: SearchResult, sort: Sort): DishCard[] {
  const cards = r.results.flatMap((g) => g.matching_dishes.map((d) => toCard(d, g.restaurant)));
  if (sort === 'price') cards.sort((a, b) => a.price_inr - b.price_inr);
  if (sort === 'rating') cards.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
  if (sort === 'eta') cards.sort((a, b) => (a.eta_minutes ?? 999) - (b.eta_minutes ?? 999));
  return cards;
}

const FILTER_LABEL: Record<string, string> = {
  query: 'the search words',
  cuisine: 'the cuisine',
  max_price_inr: 'the price limit',
  min_rating: 'the rating',
  max_eta_minutes: 'the delivery time',
  spice: 'the spice level',
};

export function Browse({
  profile,
  cart,
  onCartChanged,
}: {
  profile: Profile;
  cart: Cart | null;
  onCartChanged: () => Promise<void>;
}) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [cards, setCards] = useState<DishCard[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Suggestions | null>(null);
  /** Suggestions show on the default view; a search the user runs takes their place. */
  const [searched, setSearched] = useState(false);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) =>
    setFilters((f) => ({ ...f, [k]: v }));

  const run = useCallback(async (f: Filters) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<SearchResult>('POST', '/search', searchBody(f));
      setResult(r);
      setCards(flatten(r, f.sort));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Search failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => void run(NO_FILTERS));
    api<Suggestions>('GET', '/suggestions')
      .then(setPicks)
      .catch(() => setPicks(null));
  }, [run, profile.version]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSearched(true);
    void run(filters);
  };
  const reset = () => {
    setSearched(false);
    setFilters(NO_FILTERS);
    void run(NO_FILTERS);
  };

  const budget = cart?.default_budget_inr ?? profile.default_budget_inr;
  const limit = cart?.explicit_max_total_inr ?? null;
  const reasonMap = (list: Suggested[]) =>
    Object.fromEntries(list.map((s) => [s.dish.id, s.reason]));

  return (
    <section className="page browse" aria-labelledby="browse-h">
      <div className="browse-head">
        <h1 id="browse-h">Browse the menu</h1>
        <p className="badge-manual">
          <Icon name="search" size={14} /> Manual browsing · catalogue search, not AI-generated
        </p>
        <p className="muted">
          Results come straight from the demo catalogue for {profile.city}. Your diet, allergies,
          open restaurants and any spending limit are always applied; checkout is the same reviewed,
          confirmed flow as with Genie.
        </p>
      </div>

      <form className="filters" onSubmit={submit} aria-label="Search filters">
        <div className="filter-search">
          <label htmlFor="f-q" className="sr-only">
            Dish or restaurant
          </label>
          <input
            id="f-q"
            type="search"
            placeholder="Dish, ingredient or restaurant (e.g. paneer, dosa)"
            value={filters.query}
            maxLength={100}
            onChange={(e) => set('query', e.target.value)}
          />
          <Button type="submit" variant="primary" busy={busy}>
            Search
          </Button>
        </div>
        <div className="filter-grid">
          <label>
            Cuisine
            <select value={filters.cuisine} onChange={(e) => set('cuisine', e.target.value)}>
              <option value="">Any</option>
              {CUISINES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label>
            Max price (₹ per dish)
            <input
              type="number"
              inputMode="numeric"
              min={1}
              value={filters.maxPrice}
              onChange={(e) => set('maxPrice', e.target.value)}
            />
          </label>
          <label>
            Spice up to
            <select value={filters.spiceMax} onChange={(e) => set('spiceMax', e.target.value)}>
              <option value="">Any</option>
              {[0, 1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n === 0 ? 'Not spicy (0)' : `${n} of 5`}
                </option>
              ))}
            </select>
          </label>
          <label>
            Delivery within (min)
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={240}
              value={filters.maxEta}
              onChange={(e) => set('maxEta', e.target.value)}
            />
          </label>
          <label>
            Diet (only stricter)
            <select value={filters.diet} onChange={(e) => set('diet', e.target.value)}>
              <option value="">My profile diet</option>
              <option value="veg">Vegetarian</option>
              <option value="jain">Jain</option>
              <option value="eggetarian">Eggetarian</option>
            </select>
          </label>
          <label>
            Sort by
            <select value={filters.sort} onChange={(e) => set('sort', e.target.value as Sort)}>
              <option value="relevance">Best match</option>
              <option value="price">Price: low to high</option>
              <option value="rating">Rating</option>
              <option value="eta">Delivery time</option>
            </select>
          </label>
        </div>
        <fieldset className="filter-allergens">
          <legend>Also exclude (your profile allergies always apply)</legend>
          <div className="chips">
            {ALLERGENS.filter((a) => !profile.allergens.includes(a)).map((a) => (
              <label key={a} className={`chip ${filters.exclude.includes(a) ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={filters.exclude.includes(a)}
                  onChange={(e) =>
                    set(
                      'exclude',
                      e.target.checked
                        ? [...filters.exclude, a]
                        : filters.exclude.filter((x) => x !== a),
                    )
                  }
                />
                {allergenLabel(a)}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="row">
          <Button type="submit" variant="secondary" busy={busy}>
            Apply filters
          </Button>
          <Button type="button" variant="ghost" onClick={reset}>
            Clear
          </Button>
        </div>
      </form>

      {!searched &&
      picks &&
      (picks.history.suggestions.length > 0 || picks.time.dishes.length > 0 || picks.time.note) ? (
        <div className="for-you">
          {picks.history.enabled && picks.history.suggestions.length > 0 ? (
            <section aria-labelledby="hist-h" className="pick-section">
              <h2 id="hist-h">From your past orders</h2>
              <p className="hint">
                Based on your {picks.history.delivered_orders} delivered order
                {picks.history.delivered_orders === 1 ? '' : 's'}, rechecked now against your diet,
                allergies, budget and open restaurants
                {picks.history.excluded
                  ? ` (${picks.history.excluded} earlier dish${picks.history.excluded === 1 ? '' : 'es'} no longer fit and ${picks.history.excluded === 1 ? 'is' : 'are'} left out)`
                  : ''}
                .{' '}
                {picks.history.spice
                  ? `Your dishes average spice level ${picks.history.spice.average} of 5. `
                  : ''}
                <a href="#/settings">Turn off</a>
              </p>
              <DishGrid
                dishes={picks.history.suggestions.map((s) => toCard(s.dish, s.restaurant))}
                reasons={reasonMap(picks.history.suggestions)}
                budget={budget}
                limit={limit}
                allergens={profile.allergens}
                onCartChanged={onCartChanged}
                keepOrder
              />
            </section>
          ) : null}
          <section aria-labelledby="time-h" className="pick-section">
            <h2 id="time-h">
              {picks.time.label} picks · {picks.time.local_time} in {profile.city}
            </h2>
            <p className="hint">{picks.time.basis}</p>
            {picks.time.dishes.length ? (
              <DishGrid
                dishes={picks.time.dishes.map((s) => toCard(s.dish, s.restaurant))}
                reasons={reasonMap(picks.time.dishes)}
                budget={budget}
                limit={limit}
                allergens={profile.allergens}
                onCartChanged={onCartChanged}
                keepOrder
              />
            ) : (
              <p className="muted">{picks.time.note}</p>
            )}
          </section>
        </div>
      ) : null}

      <div aria-live="polite" className="browse-results">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {result?.notices.map((n) => (
          <p key={n} className="hint">
            {n}
          </p>
        ))}
        {result && cards.length === 0 && !error ? (
          <Notice tone="info">
            Nothing matches with your diet, allergies and these filters.
            {result.empty_reason?.relaxation_options.length
              ? ` Try relaxing ${result.empty_reason.relaxation_options
                  .map(
                    (o) =>
                      `${FILTER_LABEL[o.filter] ?? o.filter} (${o.would_match_restaurants} restaurant${o.would_match_restaurants === 1 ? '' : 's'})`,
                  )
                  .join(' or ')}.`
              : ''}
          </Notice>
        ) : null}
        {cards.length > 0 ? (
          <>
            <h2 className="results-h">
              {searched ? '' : 'All open restaurants: '}
              {cards.length} dish{cards.length === 1 ? '' : 'es'} from {result?.results.length}{' '}
              restaurant{result?.results.length === 1 ? '' : 's'}
            </h2>
            <DishGrid
              dishes={cards}
              budget={budget}
              limit={limit}
              allergens={profile.allergens}
              onCartChanged={onCartChanged}
              initial={12}
              keepOrder={filters.sort !== 'relevance'}
            />
          </>
        ) : null}
      </div>
    </section>
  );
}
