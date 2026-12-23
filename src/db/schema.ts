import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const dietEnum = pgEnum("diet", [
  "veg",
  "nonveg",
  "jain",
  "eggetarian",
]);

export const vegTypeEnum = pgEnum("veg_type", ["veg", "nonveg", "egg"]);

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const profiles = pgTable(
  "profiles",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    city: text("city").notNull(),
    diet: dietEnum("diet").notNull(),
    allergens: text("allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    defaultBudget: integer("default_budget"),
  },
  (table) => [
    check(
      "profiles_allergens_allowed",
      sql`${table.allergens} <@ ARRAY['dairy','egg','gluten','peanut','shellfish','soy','tree_nut']::text[]`,
    ),
    check(
      "profiles_default_budget_positive",
      sql`${table.defaultBudget} IS NULL OR ${table.defaultBudget} > 0`,
    ),
  ],
);

export const restaurants = pgTable(
  "restaurants",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    cuisine: text("cuisine").notNull(),
    description: text("description").notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    rating: doublePrecision("rating").notNull(),
    openHours: text("open_hours").notNull(),
    isOpen: boolean("is_open").notNull(),
    priceBand: integer("price_band").notNull(),
  },
  (table) => [
    check(
      "restaurants_price_band_range",
      sql`${table.priceBand} >= 1 AND ${table.priceBand} <= 4`,
    ),
    check(
      "restaurants_rating_range",
      sql`${table.rating} >= 0 AND ${table.rating} <= 5`,
    ),
  ],
);

export const dishes = pgTable(
  "dishes",
  {
    id: text("id").primaryKey(),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    vegType: vegTypeEnum("veg_type").notNull(),
    jainFriendly: boolean("jain_friendly").notNull(),
    spiceLevel: integer("spice_level").notNull(),
    allergens: text("allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    price: integer("price").notNull(),
    prepMinutes: integer("prep_minutes").notNull(),
    rating: doublePrecision("rating").notNull(),
  },
  (table) => [
    check(
      "dishes_spice_level_range",
      sql`${table.spiceLevel} >= 0 AND ${table.spiceLevel} <= 5`,
    ),
    check(
      "dishes_allergens_allowed",
      sql`${table.allergens} <@ ARRAY['dairy','egg','gluten','peanut','shellfish','soy','tree_nut']::text[]`,
    ),
    check("dishes_price_nonnegative", sql`${table.price} >= 0`),
    check("dishes_prep_minutes_positive", sql`${table.prepMinutes} > 0`),
    check(
      "dishes_rating_range",
      sql`${table.rating} >= 0 AND ${table.rating} <= 5`,
    ),
  ],
);

export const carts = pgTable(
  "carts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("carts_user_active_unique")
      .on(table.userId)
      .where(sql`${table.status} = 'active'`),
  ],
);

export const cartItems = pgTable(
  "cart_items",
  {
    cartId: text("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id, { onDelete: "restrict" }),
    qty: integer("qty").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.cartId, table.dishId] }),
    check("cart_items_qty_positive", sql`${table.qty} > 0`),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "restrict" }),
    status: text("status").notNull(),
    total: integer("total").notNull(),
    deliveryAddress: text("delivery_address").notNull(),
    etaMinutes: integer("eta_minutes").notNull(),
    placedAt: timestamp("placed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("orders_total_nonnegative", sql`${table.total} >= 0`),
    check("orders_eta_minutes_positive", sql`${table.etaMinutes} > 0`),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    price: integer("price").notNull(),
    qty: integer("qty").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orderId, table.dishId] }),
    check("order_items_price_nonnegative", sql`${table.price} >= 0`),
    check("order_items_qty_positive", sql`${table.qty} > 0`),
  ],
);

export const confirmations = pgTable(
  "confirmations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cartHash: text("cart_hash").notNull(),
    total: integer("total").notNull(),
    requiresExtraConfirmation: boolean("requires_extra_confirmation")
      .notNull()
      .default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (table) => [
    check("confirmations_total_nonnegative", sql`${table.total} >= 0`),
  ],
);

export const apiTokens = pgTable("api_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const conversations = pgTable("conversations", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  pendingConfirmationId: text("pending_confirmation_id").references(
    () => confirmations.id,
    { onDelete: "set null" },
  ),
  pendingRequiresExtra: boolean("pending_requires_extra")
    .notNull()
    .default(false),
  pendingExtraPrompted: boolean("pending_extra_prompted")
    .notNull()
    .default(false),
  pendingSetAt: timestamp("pending_set_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const chatMessages = pgTable("chat_messages", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  content: text("content").notNull(),
  toolCalls: jsonb("tool_calls"),
  provider: text("provider"),
  model: text("model"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
