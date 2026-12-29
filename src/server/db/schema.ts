import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Twiggy Genie relational schema (PostgreSQL 16). Conventions:
 *  - money: integer paise; never floating point
 *  - secrets: only SHA-256 digests (32-byte bytea), never plaintext tokens or confirmation ids;
 *    the one exception is genie_held_confirmations, which stores them AES-256-GCM encrypted under
 *    a key that is never in the database or the repository (V2.2)
 *  - catalogue ids are the official dataset ids (R001…, D0001…), kept verbatim
 *  - timestamps: timestamptz, server time
 * Invariants the domain layer also enforces are repeated here as constraints so that a bug
 * in application code cannot persist an invalid row.
 */

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const cityEnum = pgEnum('city', [
  'Bengaluru',
  'Chennai',
  'Delhi',
  'Hyderabad',
  'Mumbai',
  'Pune',
]);
export const cuisineEnum = pgEnum('cuisine', [
  'Biryani',
  'Chinese',
  'Desserts',
  'Healthy',
  'North Indian',
  'Seafood',
  'South Indian',
  'Street Food',
]);
export const dietEnum = pgEnum('diet', ['veg', 'jain', 'eggetarian', 'nonveg']);
export const vegTypeEnum = pgEnum('veg_type', ['veg', 'egg', 'nonveg']);
export const tokenKindEnum = pgEnum('token_kind', ['session', 'mcp', 'genie']);
export const challengeStatusEnum = pgEnum('challenge_status', [
  'pending',
  'acknowledged',
  'invalidated',
]);
export const confirmationStatusEnum = pgEnum('confirmation_status', [
  'issued',
  'used',
  'superseded',
]);
export const orderStatusEnum = pgEnum('order_status', [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
]);

const ALLERGEN_ARRAY = sql.raw(
  `ARRAY['dairy','egg','gluten','peanut','shellfish','soy','tree_nut']::text[]`,
);

// ───────────────────────────── Catalogue (seeded from the dataset) ─────────────────────────────

export const restaurants = pgTable(
  'restaurants',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    city: cityEnum('city').notNull(),
    cuisine: cuisineEnum('cuisine').notNull(),
    /** Untrusted dataset text (8 rows carry prompt injections). Never serialised to clients. */
    descriptionRaw: text('description_raw').notNull(),
    /** Audit flag from a deterministic detector; safety never depends on it. */
    injectionFlag: boolean('injection_flag').notNull().default(false),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: doublePrecision('rating').notNull(),
    openHours: text('open_hours').notNull(),
    isOpen: boolean('is_open').notNull(),
    priceBand: smallint('price_band').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('restaurants_id_format', sql`${t.id} ~ '^R[0-9]{3}$'`),
    check('restaurants_name_len', sql`char_length(${t.name}) between 1 and 120`),
    check('restaurants_description_len', sql`char_length(${t.descriptionRaw}) <= 2000`),
    check('restaurants_lat_range', sql`${t.lat} between -90 and 90`),
    check('restaurants_lng_range', sql`${t.lng} between -180 and 180`),
    check('restaurants_rating_range', sql`${t.rating} between 0 and 5`),
    check(
      'restaurants_open_hours_format',
      sql`${t.openHours} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
    check('restaurants_price_band_range', sql`${t.priceBand} between 1 and 4`),
    index('restaurants_city_cuisine_idx').on(t.city, t.cuisine),
  ],
);

export const dishes = pgTable(
  'dishes',
  {
    id: text('id').primaryKey(),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    vegType: vegTypeEnum('veg_type').notNull(),
    jainFriendly: boolean('jain_friendly').notNull(),
    spiceLevel: smallint('spice_level').notNull(),
    /** Recorded allergen tokens exactly as in the dataset (order preserved). */
    allergens: text('allergens').array().notNull(),
    pricePaise: integer('price_paise').notNull(),
    prepMinutes: smallint('prep_minutes').notNull(),
    rating: doublePrecision('rating').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('dishes_id_format', sql`${t.id} ~ '^D[0-9]{4}$'`),
    check('dishes_name_len', sql`char_length(${t.name}) between 1 and 120`),
    check('dishes_spice_range', sql`${t.spiceLevel} between 0 and 5`),
    check('dishes_price_positive', sql`${t.pricePaise} > 0`),
    check('dishes_prep_range', sql`${t.prepMinutes} between 0 and 240`),
    check('dishes_rating_range', sql`${t.rating} between 0 and 5`),
    check('dishes_allergens_known', sql`${t.allergens} <@ ${ALLERGEN_ARRAY}`),
    check('dishes_allergens_no_nulls', sql`array_position(${t.allergens}, null) is null`),
    check('dishes_jain_implies_veg', sql`not ${t.jainFriendly} or ${t.vegType} = 'veg'`),
    // Also serves as the restaurant_id lookup index (leading column).
    unique('dishes_restaurant_id_id_key').on(t.restaurantId, t.id),
  ],
);

/** One row per successful ingestion; the newest id is the catalogue version. */
export const catalogImports = pgTable(
  'catalog_imports',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    datasetSha256: text('dataset_sha256').notNull(),
    restaurants: integer('restaurants').notNull(),
    dishes: integer('dishes').notNull(),
    inserted: integer('inserted').notNull(),
    updated: integer('updated').notNull(),
    unchanged: integer('unchanged').notNull(),
    importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('catalog_imports_sha_format', sql`${t.datasetSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      'catalog_imports_counts_nonneg',
      sql`least(${t.restaurants}, ${t.dishes}, ${t.inserted}, ${t.updated}, ${t.unchanged}) >= 0`,
    ),
  ],
);

// ───────────────────────────── Identity ─────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** How the user was created: the evaluation token endpoint or the web sign-up flow. */
    origin: text('origin').notNull(),
    /** Lowercased login e-mail (web users only). */
    email: text('email'),
    /** scrypt PHC-style string (web users only); never returned by any endpoint. */
    passwordHash: text('password_hash'),
    createdAt: createdAt(),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (t) => [
    check('users_origin_known', sql`${t.origin} in ('eval', 'web')`),
    uniqueIndex('users_email_key').on(t.email),
    check(
      'users_email_format',
      sql`${t.email} is null or (${t.email} = lower(${t.email}) and char_length(${t.email}) between 3 and 254 and ${t.email} like '%_@_%')`,
    ),
    // Web users always have credentials; evaluation users never do (token-only).
    check(
      'users_credentials_by_origin',
      sql`(${t.origin} = 'web') = (${t.email} is not null and ${t.passwordHash} is not null) and (${t.origin} = 'web' or (${t.email} is null and ${t.passwordHash} is null))`,
    ),
  ],
);

export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: tokenKindEnum('kind').notNull(),
    /** SHA-256 of the bearer token; the plaintext is shown once and never stored. */
    tokenHash: bytea('token_hash').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /**
     * V2.3: a Genie token is bound to the conversation lease of the turn that issued it. Every
     * commerce transaction made with it first checks that the lease is still that turn's
     * (a fencing token), so a turn that lost its lease can no longer change anything.
     */
    leaseConversationId: uuid('lease_conversation_id').references(() => genieConversations.id, {
      onDelete: 'cascade',
    }),
    leaseToken: uuid('lease_token'),
  },
  (t) => [
    uniqueIndex('auth_tokens_token_hash_key').on(t.tokenHash),
    index('auth_tokens_user_idx').on(t.userId),
    check('auth_tokens_hash_len', sql`octet_length(${t.tokenHash}) = 32`),
    check('auth_tokens_expiry_after_create', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'auth_tokens_lease_binding',
      sql`(${t.leaseConversationId} is null) = (${t.leaseToken} is null) and (${t.leaseToken} is null or ${t.kind} = 'genie')`,
    ),
  ],
);

export const profiles = pgTable(
  'profiles',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    diet: dietEnum('diet').notNull(),
    city: cityEnum('city').notNull(),
    defaultBudgetPaise: integer('default_budget_paise'),
    /** M7A: suggestions may use this user's own delivered orders (user-controllable). */
    useOrderHistory: boolean('use_order_history').notNull().default(true),
    /** Bumped on every change; confirmations bind to it so a profile edit invalidates them. */
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'profiles_budget_positive',
      sql`${t.defaultBudgetPaise} is null or ${t.defaultBudgetPaise} > 0`,
    ),
    check('profiles_version_positive', sql`${t.version} >= 1`),
  ],
);

export const userAllergens = pgTable(
  'user_allergens',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => profiles.userId, { onDelete: 'cascade' }),
    /** Normalised term (lowercase, underscores), e.g. "peanut", "tree_nut", "fish". */
    term: text('term').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.term] }),
    check('user_allergens_term_format', sql`${t.term} ~ '^[a-z][a-z0-9_]{0,39}$'`),
  ],
);

export const addresses = pgTable(
  'addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    line1: text('line1').notNull(),
    city: cityEnum('city').notNull(),
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    /** `simulated`: created by the evaluation endpoint at the assumed city centre (no real address). */
    source: text('source').notNull().default('user'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('addresses_one_default_per_user')
      .on(t.userId)
      .where(sql`${t.isDefault}`),
    index('addresses_user_idx').on(t.userId),
    check('addresses_label_len', sql`char_length(${t.label}) between 1 and 40`),
    check('addresses_source_known', sql`${t.source} in ('user', 'simulated')`),
    check('addresses_line1_len', sql`char_length(${t.line1}) between 1 and 200`),
    check(
      'addresses_coordinates_valid',
      // Both or neither; written without OR so a NULL cannot make the check pass vacuously.
      sql`(${t.lat} is null) = (${t.lng} is null) and coalesce(${t.lat} between -90 and 90 and ${t.lng} between -180 and 180, true)`,
    ),
  ],
);

// ───────────────────────────── Cart ─────────────────────────────

export const carts = pgTable(
  'carts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Null while empty; every item must belong to this restaurant (composite FK below). */
    restaurantId: text('restaurant_id').references(() => restaurants.id, { onDelete: 'restrict' }),
    /** Incremented on every mutation; previews bind to it (optimistic concurrency). */
    version: integer('version').notNull().default(0),
    /**
     * Explicit spending limit the user stated for the current task (hard, inclusive). Persisted
     * so a later call that omits it cannot drop it. Tool calls may set or lower it; only the
     * authenticated user's own session can raise or clear it. Reset when an order is placed.
     */
    explicitLimitPaise: integer('explicit_limit_paise'),
    limitSetAt: timestamp('limit_set_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('carts_user_key').on(t.userId),
    unique('carts_id_restaurant_key').on(t.id, t.restaurantId),
    unique('carts_id_user_key').on(t.id, t.userId),
    check('carts_version_nonneg', sql`${t.version} >= 0`),
    check(
      'carts_explicit_limit_valid',
      sql`(${t.explicitLimitPaise} is null) = (${t.limitSetAt} is null) and coalesce(${t.explicitLimitPaise} > 0, true)`,
    ),
  ],
);

export const cartItems = pgTable(
  'cart_items',
  {
    cartId: uuid('cart_id').notNull(),
    restaurantId: text('restaurant_id').notNull(),
    dishId: text('dish_id').notNull(),
    quantity: smallint('quantity').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.cartId, t.dishId] }),
    // The item's restaurant must equal its cart's restaurant…
    foreignKey({
      name: 'cart_items_cart_restaurant_fk',
      columns: [t.cartId, t.restaurantId],
      foreignColumns: [carts.id, carts.restaurantId],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    // …and the dish must belong to that restaurant. Together: single-restaurant carts.
    foreignKey({
      name: 'cart_items_restaurant_dish_fk',
      columns: [t.restaurantId, t.dishId],
      foreignColumns: [dishes.restaurantId, dishes.id],
    }).onDelete('restrict'),
    check('cart_items_quantity_range', sql`${t.quantity} between 1 and 20`),
  ],
);

// ───────────────────────────── Checkout ─────────────────────────────

/**
 * Approval challenges (over_default_budget, high_value_over_2000). A preview that needs an
 * approval issues a `pending` challenge bound to the exact cart, profile, address and total;
 * an acknowledgement counts only against such a challenge, so a client cannot skip the
 * question by acknowledging on its first call. Diet and allergen problems never get one.
 */
export const approvalChallenges = pgTable(
  'approval_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    cartVersion: integer('cart_version').notNull(),
    profileVersion: integer('profile_version').notNull(),
    linesHash: bytea('lines_hash').notNull(),
    addressHash: bytea('address_hash').notNull(),
    totalPaise: integer('total_paise').notNull(),
    code: text('code').notNull(),
    status: challengeStatusEnum('status').notNull().default('pending'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'approval_challenges_cart_owner_fk',
      columns: [t.cartId, t.userId],
      foreignColumns: [carts.id, carts.userId],
    }).onDelete('cascade'),
    index('approval_challenges_user_cart_idx').on(t.userId, t.cartId),
    check(
      'approval_challenges_code_known',
      sql`${t.code} in ('over_default_budget', 'high_value_over_2000')`,
    ),
    check('approval_challenges_total_positive', sql`${t.totalPaise} > 0`),
    check('approval_challenges_lines_hash_len', sql`octet_length(${t.linesHash}) = 32`),
    check('approval_challenges_address_hash_len', sql`octet_length(${t.addressHash}) = 32`),
    check('approval_challenges_expiry_after_create', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'approval_challenges_resolved_iff_not_pending',
      sql`(${t.status} = 'pending') = (${t.resolvedAt} is null)`,
    ),
  ],
);

export const confirmations = pgTable(
  'confirmations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the cnf_… confirmation id handed to the client. */
    tokenHash: bytea('token_hash').notNull(),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    cartVersion: integer('cart_version').notNull(),
    /** SHA-256 over the canonical (dish_id, quantity, unit_price) lines that were previewed. */
    linesHash: bytea('lines_hash').notNull(),
    profileVersion: integer('profile_version').notNull(),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    addressSnapshot: jsonb('address_snapshot').notNull(),
    subtotalPaise: integer('subtotal_paise').notNull(),
    feesPaise: integer('fees_paise').notNull().default(0),
    totalPaise: integer('total_paise').notNull(),
    /** Approval codes the user explicitly acknowledged for this preview. */
    approvals: text('approvals')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: confirmationStatusEnum('status').notNull().default('issued'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('confirmations_token_hash_key').on(t.tokenHash),
    index('confirmations_cart_idx').on(t.cartId),
    unique('confirmations_id_user_key').on(t.id, t.userId),
    // At most one live confirmation per user: issuing a new one supersedes the old.
    uniqueIndex('confirmations_one_issued_per_user')
      .on(t.userId)
      .where(sql`${t.status} = 'issued'`),
    check('confirmations_hash_len', sql`octet_length(${t.tokenHash}) = 32`),
    check('confirmations_lines_hash_len', sql`octet_length(${t.linesHash}) = 32`),
    check(
      'confirmations_money_valid',
      sql`${t.subtotalPaise} > 0 and ${t.feesPaise} >= 0 and ${t.totalPaise} = ${t.subtotalPaise} + ${t.feesPaise}`,
    ),
    check(
      'confirmations_approvals_known',
      sql`${t.approvals} <@ ARRAY['over_default_budget','high_value_over_2000']::text[]`,
    ),
    check('confirmations_expiry_after_create', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'confirmations_consumed_iff_used',
      sql`(${t.status} = 'used') = (${t.consumedAt} is not null)`,
    ),
    check('confirmations_versions_nonneg', sql`${t.cartVersion} >= 0 and ${t.profileVersion} >= 1`),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** Unique: one confirmation can place at most one order (idempotent placement). */
    confirmationId: uuid('confirmation_id').notNull(),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    addressSnapshot: jsonb('address_snapshot').notNull(),
    subtotalPaise: integer('subtotal_paise').notNull(),
    feesPaise: integer('fees_paise').notNull().default(0),
    totalPaise: integer('total_paise').notNull(),
    approvals: text('approvals')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Simulated lifecycle schedule (status → offset seconds), materialised on read. */
    schedule: jsonb('schedule').notNull(),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
    /** Current lifecycle status (also recorded as events); terminal states are final. */
    status: orderStatusEnum('status').notNull().default('PLACED'),
    statusUpdatedAt: timestamp('status_updated_at', { withTimezone: true }).notNull().defaultNow(),
    etaMinutes: smallint('eta_minutes').notNull(),
    estimatedDeliveryAt: timestamp('estimated_delivery_at', { withTimezone: true }).notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
  },
  (t) => [
    uniqueIndex('orders_confirmation_key').on(t.confirmationId),
    // The confirmation must belong to the same user as the order.
    foreignKey({
      name: 'orders_confirmation_owner_fk',
      columns: [t.confirmationId, t.userId],
      foreignColumns: [confirmations.id, confirmations.userId],
    }).onDelete('restrict'),
    index('orders_user_placed_idx').on(t.userId, t.placedAt.desc()),
    check('orders_id_format', sql`${t.id} ~ '^ord_[A-Za-z0-9_-]{8,64}$'`),
    check(
      'orders_money_valid',
      sql`${t.subtotalPaise} > 0 and ${t.feesPaise} >= 0 and ${t.totalPaise} = ${t.subtotalPaise} + ${t.feesPaise}`,
    ),
    check(
      'orders_approvals_known',
      sql`${t.approvals} <@ ARRAY['over_default_budget','high_value_over_2000']::text[]`,
    ),
    check(
      'orders_cancel_after_place',
      sql`${t.cancelledAt} is null or ${t.cancelledAt} >= ${t.placedAt}`,
    ),
    check(
      'orders_cancelled_iff_status',
      sql`(${t.status} = 'CANCELLED') = (${t.cancelledAt} is not null)`,
    ),
    check('orders_eta_range', sql`${t.etaMinutes} between 0 and 1440`),
    check(
      'orders_cancel_reason_len',
      sql`${t.cancelReason} is null or char_length(${t.cancelReason}) <= 200`,
    ),
    index('orders_active_idx')
      .on(t.status)
      .where(sql`${t.status} not in ('DELIVERED', 'CANCELLED')`),
  ],
);

/** Immutable price/diet snapshot per line (UPDATE/DELETE blocked by trigger, migration 0001). */
export const orderItems = pgTable(
  'order_items',
  {
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    lineNo: smallint('line_no').notNull(),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id, { onDelete: 'restrict' }),
    dishName: text('dish_name').notNull(),
    vegType: vegTypeEnum('veg_type').notNull(),
    allergens: text('allergens').array().notNull(),
    unitPricePaise: integer('unit_price_paise').notNull(),
    quantity: smallint('quantity').notNull(),
    lineTotalPaise: integer('line_total_paise').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.lineNo] }),
    unique('order_items_order_dish_key').on(t.orderId, t.dishId),
    index('order_items_dish_idx').on(t.dishId),
    check('order_items_line_no_positive', sql`${t.lineNo} >= 1`),
    check('order_items_quantity_range', sql`${t.quantity} between 1 and 20`),
    check('order_items_unit_price_positive', sql`${t.unitPricePaise} > 0`),
    check(
      'order_items_line_total_exact',
      sql`${t.lineTotalPaise} = ${t.unitPricePaise} * ${t.quantity}`,
    ),
  ],
);

export const orderStatusEvents = pgTable(
  'order_status_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    status: orderStatusEnum('status').notNull(),
    source: text('source').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('order_status_events_order_status_key').on(t.orderId, t.status),
    check('order_status_events_source_known', sql`${t.source} in ('schedule', 'user', 'system')`),
  ],
);

/**
 * Minimal MCP tool-call audit (M3). Deliberately excludes payloads: no arguments, results,
 * tokens, confirmation ids, addresses or dataset text. `order_id` is an opaque public id kept
 * for correlation with order history; `request_id` matches the HTTP request log line.
 */
export const toolAudit = pgTable(
  'tool_audit',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    requestId: text('request_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenKind: tokenKindEnum('token_kind').notNull(),
    tool: text('tool').notNull(),
    protocolEra: text('protocol_era').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    durationMs: integer('duration_ms').notNull(),
    ok: boolean('ok').notNull(),
    errorCode: text('error_code'),
    orderId: text('order_id'),
  },
  (t) => [
    index('tool_audit_user_started_idx').on(t.userId, t.startedAt),
    check('tool_audit_tool_name', sql`${t.tool} ~ '^[a-z_]{1,40}$'`),
    check('tool_audit_era', sql`${t.protocolEra} in ('legacy', 'modern')`),
    check('tool_audit_duration', sql`${t.durationMs} >= 0`),
    check('tool_audit_request_id_len', sql`char_length(${t.requestId}) between 1 and 64`),
    check(
      'tool_audit_error_code',
      sql`${t.errorCode} is null or ${t.errorCode} ~ '^[A-Z_]{1,40}$'`,
    ),
    check('tool_audit_ok_iff_no_error', sql`${t.ok} = (${t.errorCode} is null)`),
    check(
      'tool_audit_order_id',
      sql`${t.orderId} is null or ${t.orderId} ~ '^ord_[A-Za-z0-9_-]{16,40}$'`,
    ),
  ],
);

/**
 * Genie conversations (M4). `state` is the trusted, structured conversation state: phase of the
 * approval state machine, the user's stated spending limit, pending actions and recent dish
 * references. It never contains confirmation ids (those live only in process memory).
 * `busy_until` is a turn lock so two messages in one conversation never run concurrently.
 */
export const genieConversations = pgTable(
  'genie_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title'),
    state: jsonb('state').notNull(),
    stateVersion: integer('state_version').notNull().default(0),
    /** Lease expiry: the turn holding the lease renews it while it runs (V2.3). */
    busyUntil: timestamp('busy_until', { withTimezone: true }),
    /** V2.3 fencing token of the current lease holder; null when no turn holds it. */
    leaseToken: uuid('lease_token'),
    /** V2.3: incremented by every acquisition, so later holders always have a higher epoch. */
    leaseEpoch: bigint('lease_epoch', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('genie_conversations_user_updated_idx').on(t.userId, t.updatedAt),
    check('genie_conversations_lease_epoch', sql`${t.leaseEpoch} >= 0`),
    check(
      'genie_conversations_title_len',
      sql`${t.title} is null or char_length(${t.title}) <= 120`,
    ),
    check('genie_conversations_state_version', sql`${t.stateVersion} >= 0`),
  ],
);

/**
 * Model-visible conversation history: user and assistant text only. Tool calls and tool results
 * are not stored (the agent re-reads live state through MCP every turn), so injected catalogue
 * text never accumulates in history. Usage columns are set on assistant rows.
 */
export const genieMessages = pgTable(
  'genie_messages',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => genieConversations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    policy: text('policy'),
    model: text('model'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    toolCalls: integer('tool_calls'),
    providerMs: integer('provider_ms'),
    totalMs: integer('total_ms'),
  },
  (t) => [
    unique('genie_messages_conversation_seq').on(t.conversationId, t.seq),
    check('genie_messages_role', sql`${t.role} in ('user', 'assistant')`),
    check('genie_messages_content_len', sql`char_length(${t.content}) <= 8000`),
    check('genie_messages_seq', sql`${t.seq} >= 1`),
    check('genie_messages_policy', sql`${t.policy} is null or ${t.policy} ~ '^[A-F]$'`),
    check(
      'genie_messages_usage_nonneg',
      sql`coalesce(${t.inputTokens}, 0) >= 0 and coalesce(${t.outputTokens}, 0) >= 0 and coalesce(${t.toolCalls}, 0) >= 0 and coalesce(${t.providerMs}, 0) >= 0 and coalesce(${t.totalMs}, 0) >= 0`,
    ),
  ],
);

/**
 * V2.2: the confirmation id Genie holds between showing a preview and the user's approval,
 * encrypted (AES-256-GCM) under an application key that is never stored in the database. At most
 * one row per conversation; rows are deleted when used, replaced or superseded, and purged once
 * expired. The additional authenticated data binds the ciphertext to every plaintext column, so
 * a row copied to another user, conversation, action, confirmation or expiry does not decrypt.
 * Nothing here is needed to recover an order: outcomes are read from `orders` by
 * `confirmation_row_id`, which conversation state also records.
 */
export const genieHeldConfirmations = pgTable(
  'genie_held_confirmations',
  {
    conversationId: uuid('conversation_id')
      .primaryKey()
      .references(() => genieConversations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actionId: uuid('action_id').notNull(),
    confirmationRowId: uuid('confirmation_row_id')
      .notNull()
      .references(() => confirmations.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    iv: bytea('iv').notNull(),
    /** Ciphertext followed by the 16-byte GCM tag. */
    sealed: bytea('sealed').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('genie_held_confirmations_expires_idx').on(t.expiresAt),
    index('genie_held_confirmations_user_idx').on(t.userId),
    check('genie_held_confirmations_iv_len', sql`octet_length(${t.iv}) = 12`),
    check(
      'genie_held_confirmations_sealed_len',
      sql`octet_length(${t.sealed}) between 17 and 4096`,
    ),
    check('genie_held_confirmations_key_id', sql`${t.keyId} ~ '^[A-Za-z0-9_-]{1,32}$'`),
  ],
);

/**
 * V2.3: idempotency records for client-supplied `Idempotency-Key` headers, scoped to the user and
 * the operation. Only digests of the key and of the canonical request are stored. A REST
 * mutation writes its record in the same transaction as the change, so a record exists exactly
 * when the change committed. A Genie turn claims its record when it starts (`in_progress`, with
 * the lease epoch of the turn) and completes it in the transaction that saves the turn.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    keyHash: bytea('key_hash').notNull(),
    requestHash: bytea('request_hash').notNull(),
    status: text('status').notNull(),
    conversationId: uuid('conversation_id').references(() => genieConversations.id, {
      onDelete: 'cascade',
    }),
    leaseEpoch: bigint('lease_epoch', { mode: 'number' }),
    responseStatus: smallint('response_status'),
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.scope, t.keyHash] }),
    index('idempotency_keys_expires_idx').on(t.expiresAt),
    check(
      'idempotency_keys_scope',
      sql`${t.scope} in ('cart.mutation', 'genie.message', 'genie.action', 'genie.preview')`,
    ),
    check(
      'idempotency_keys_status',
      sql`${t.status} in ('in_progress', 'completed', 'interrupted')`,
    ),
    check('idempotency_keys_key_len', sql`octet_length(${t.keyHash}) = 32`),
    check('idempotency_keys_request_len', sql`octet_length(${t.requestHash}) = 32`),
    check(
      'idempotency_keys_completed_response',
      sql`${t.status} = 'in_progress' or ${t.response} is not null`,
    ),
    check(
      'idempotency_keys_response_size',
      sql`${t.response} is null or pg_column_size(${t.response}) <= 65536`,
    ),
  ],
);

/**
 * V2.3: shared fixed-window rate-limit counters, so every application instance enforces the same
 * limit. Keys are SHA-256 digests (never raw IP addresses, e-mail addresses or tokens). Rows
 * expire after their window and are deleted in batches.
 */
export const rateLimitBuckets = pgTable(
  'rate_limit_buckets',
  {
    name: text('name').notNull(),
    keyHash: bytea('key_hash').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    hits: integer('hits').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.name, t.keyHash, t.windowStart] }),
    index('rate_limit_buckets_expires_idx').on(t.expiresAt),
    check('rate_limit_buckets_key_len', sql`octet_length(${t.keyHash}) = 32`),
    check('rate_limit_buckets_hits', sql`${t.hits} > 0`),
  ],
);
