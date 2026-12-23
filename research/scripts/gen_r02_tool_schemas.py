"""Generates research/R02_TOOL_SCHEMAS.json (design artifact, not production code)."""
import json, sys

D = "#/$defs/"
ref = lambda n: {"$ref": D + n}
s = lambda **k: {"type": "string", **k}
i = lambda **k: {"type": "integer", **k}
b = lambda **k: {"type": "boolean", **k}
arr = lambda it, **k: {"type": "array", "items": it, **k}
def obj(props, req=(), **k):
    return {"type": "object", "properties": props, "required": list(req), "additionalProperties": False, **k}
nullable = lambda sch: {"anyOf": [sch, {"type": "null"}]}

CUISINES = ["Biryani", "Chinese", "Desserts", "Healthy", "North Indian", "Seafood", "South Indian", "Street Food"]
CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"]
STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]
ERROR_CODES = {
    "VALIDATION_ERROR": "Arguments failed schema or business validation (bad id format, quantity out of range).",
    "NOT_FOUND": "Restaurant, dish or order does not exist or does not belong to the caller (never distinguishes the two).",
    "RESTAURANT_CLOSED": "Restaurant is_open=false; it cannot take orders.",
    "OUT_OF_DELIVERY_AREA": "Restaurant city differs from the user's delivery city.",
    "DIET_CONFLICT": "Dish veg_type/jain flag is incompatible with the user's diet.",
    "ALLERGEN_CONFLICT": "Dish records an allergen the user listed (or a supplementary name-based flag for an untracked allergen).",
    "CART_RESTAURANT_CONFLICT": "Cart holds dishes from another restaurant; retry with replace_cart=true after asking the user.",
    "CART_LIMIT": "Line quantity above 20 or cart above 50 items.",
    "CART_EMPTY": "Nothing to preview.",
    "BUDGET_EXCEEDED": "Total exceeds the explicit max_total_inr given for this order.",
    "CONFIRMATION_NOT_FOUND": "Unknown confirmation id, or it belongs to another user.",
    "CONFIRMATION_EXPIRED": "Confirmation older than its expires_at; run preview_order again.",
    "PREVIEW_STALE": "Cart, prices, profile or address changed after the preview; run preview_order again and re-confirm with the user.",
    "CANCEL_NOT_ALLOWED": "Order is past ACCEPTED (or already cancelled/delivered).",
    "RATE_LIMITED": "Too many calls for this token; retry after details.retry_after_seconds.",
    "INTERNAL_ERROR": "Unexpected server failure; safe to retry read-only tools only.",
}

defs = {
    "RestaurantId": s(pattern="^R[0-9]{3}$", description="Original dataset id, e.g. R001."),
    "DishId": s(pattern="^D[0-9]{4}$", description="Original dataset id, e.g. D0001."),
    "OrderId": s(pattern="^ord_[A-Za-z0-9_-]{16,40}$"),
    "ConfirmationId": s(pattern="^cnf_[A-Za-z0-9_-]{22,64}$", description="Opaque, single-use, user-bound, expires 10 minutes after issue."),
    "Inr": i(minimum=0, description="Whole rupees. Server stores integer paise; dataset prices are whole rupees."),
    "Cuisine": s(enum=CUISINES),
    "VegType": s(enum=["veg", "egg", "nonveg"]),
    "OrderStatus": s(enum=STATUSES),
    "Reason": obj({"code": s(), "detail": s()}, ["code", "detail"]),
    "EtaBasis": obj({
        "address_basis": s(enum=["profile_address", "city_centre_assumed"]),
        "model": s(description="Human-readable formula, e.g. prep + haversine x 1.3 at 20 km/h"),
        "estimate_only": {"const": True},
    }, ["address_basis", "model", "estimate_only"]),
    "RestaurantSummary": obj({
        "id": ref("RestaurantId"), "name": s(), "city": s(enum=CITIES), "cuisine": ref("Cuisine"),
        "rating": {"type": "number", "minimum": 0, "maximum": 5}, "price_band": i(minimum=1, maximum=4),
        "is_open": b(), "listed_hours": s(description="Dataset open_hours, informational only"),
        "distance_km": nullable({"type": "number", "minimum": 0}),
        "summary": s(description="Server-generated from structured fields. Raw dataset descriptions are never returned."),
    }, ["id", "name", "city", "cuisine", "rating", "price_band", "is_open", "listed_hours", "distance_km", "summary"]),
    "DishSummary": obj({
        "id": ref("DishId"), "restaurant_id": ref("RestaurantId"), "name": s(), "price_inr": ref("Inr"),
        "veg_type": ref("VegType"), "jain_friendly": b(), "spice_level": i(minimum=0, maximum=5),
        "recorded_allergens": arr(s(), description="Exactly as recorded in the dataset; absence is not a safety guarantee."),
        "rating": {"type": "number"}, "prep_minutes": i(minimum=0), "eta_minutes": nullable(i(minimum=0)),
        "compatible": b(description="True only if diet, allergen, open and delivery-area checks all pass."),
        "incompatibility_reasons": arr(ref("Reason")),
        "advisories": arr(ref("Reason"), description="Supplementary flags, e.g. untracked allergen, peanut vs tree-nut note."),
    }, ["id", "restaurant_id", "name", "price_inr", "veg_type", "jain_friendly", "spice_level", "recorded_allergens",
        "rating", "prep_minutes", "eta_minutes", "compatible", "incompatibility_reasons", "advisories"]),
    "CartLine": obj({
        "dish_id": ref("DishId"), "name": s(), "unit_price_inr": ref("Inr"), "quantity": i(minimum=1, maximum=20),
        "line_total_inr": ref("Inr"), "veg_type": ref("VegType"), "recorded_allergens": arr(s()),
        "compatible": b(), "issues": arr(ref("Reason")),
    }, ["dish_id", "name", "unit_price_inr", "quantity", "line_total_inr", "veg_type", "recorded_allergens", "compatible", "issues"]),
    "Cart": obj({
        "cart_version": i(minimum=0, description="Increments on every mutation; previews bind to it."),
        "restaurant": nullable(obj({"id": ref("RestaurantId"), "name": s(), "is_open": b()}, ["id", "name", "is_open"])),
        "lines": arr(ref("CartLine")), "item_count": i(minimum=0), "subtotal_inr": ref("Inr"),
        "default_budget_inr": nullable(ref("Inr")), "within_default_budget": nullable(b()),
        "eta_minutes": nullable(i(minimum=0)), "warnings": arr(ref("Reason")),
    }, ["cart_version", "restaurant", "lines", "item_count", "subtotal_inr", "default_budget_inr", "within_default_budget", "eta_minutes", "warnings"]),
    "ToolError": obj({
        "error": obj({
            "code": s(enum=list(ERROR_CODES)), "message": s(), "retryable": b(),
            "details": {"type": "object"}, "suggested_next_step": s(),
        }, ["code", "message", "retryable"]),
    }, ["error"], description="Returned in a tools/call result with isError: true, as the JSON text of the content block. Protocol errors (unknown tool, malformed JSON-RPC) stay JSON-RPC errors."),
}

profile_applied = obj({
    "diet": s(enum=["veg", "jain", "eggetarian", "nonveg"]), "city": s(enum=CITIES),
    "allergens": arr(s()), "unverified_allergens": arr(s(), description="Profile allergens the dataset does not track (e.g. fish)."),
}, ["diet", "city", "allergens", "unverified_allergens"])

tools = {
    "search_restaurants": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
        "description": "Search open restaurants in the user's delivery city. The user's diet and allergens are always applied and cannot be relaxed; optional filters only narrow results. Returns restaurants with their best matching compatible dishes and an ETA estimate.",
        "inputSchema": obj({
            "query": s(maxLength=100, description="Free text matched against dish names, restaurant names and cuisine."),
            "cuisine": ref("Cuisine"),
            "max_price_inr": i(minimum=1, maximum=100000, description="Per-dish price cap."),
            "min_rating": {"type": "number", "minimum": 0, "maximum": 5},
            "max_eta_minutes": i(minimum=1, maximum=240),
            "spice_min": i(minimum=0, maximum=5), "spice_max": i(minimum=0, maximum=5),
            "diet_filter": s(enum=["veg", "jain", "eggetarian"], description="Tightens (never loosens) the profile diet."),
            "exclude_allergens": arr(s(maxLength=40), maxItems=20, description="Extra allergens for this search only."),
            "sort": s(enum=["relevance", "rating", "eta", "price"], default="relevance"),
            "limit": i(minimum=1, maximum=10, default=5),
            "dishes_per_restaurant": i(minimum=1, maximum=5, default=3),
        }),
        "outputSchema": obj({
            "profile_applied": profile_applied, "eta_basis": ref("EtaBasis"),
            "results": arr(obj({"restaurant": ref("RestaurantSummary"), "matching_dishes": arr(ref("DishSummary")),
                                "match_count": i(minimum=0)}, ["restaurant", "matching_dishes", "match_count"])),
            "total_matching_restaurants": i(minimum=0),
            "empty_reason": nullable(obj({
                "code": s(enum=["NO_MATCH", "CUISINE_NOT_IN_CITY", "ALL_MATCHES_CONFLICT_WITH_PROFILE", "ALL_MATCHES_CLOSED"]),
                "blocking_filters": arr(s()),
                "relaxation_options": arr(obj({"filter": s(), "would_match_restaurants": i(minimum=0)}, ["filter", "would_match_restaurants"])),
            }, ["code", "blocking_filters", "relaxation_options"])),
            "notices": arr(s()),
        }, ["profile_applied", "eta_basis", "results", "total_matching_restaurants", "empty_reason", "notices"]),
        "errors": ["VALIDATION_ERROR", "RATE_LIMITED"],
    },
    "get_menu": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
        "description": "Full menu (25 dishes) of one restaurant by original id. Every dish carries compatible=true/false with reasons for this user. Restaurant descriptions are not returned.",
        "inputSchema": obj({"restaurant_id": ref("RestaurantId"),
                            "compatible_only": b(default=False)}, ["restaurant_id"]),
        "outputSchema": obj({"restaurant": ref("RestaurantSummary"), "eta_basis": ref("EtaBasis"),
                             "dishes": arr(ref("DishSummary")),
                             "counts": obj({"total": i(minimum=0), "compatible": i(minimum=0)}, ["total", "compatible"]),
                             "notices": arr(s())}, ["restaurant", "eta_basis", "dishes", "counts", "notices"]),
        "errors": ["VALIDATION_ERROR", "NOT_FOUND", "RATE_LIMITED"],
    },
    "add_to_cart": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False},
        "description": "Add, change, remove or swap a cart line. mode=add increments; mode=set sets the absolute quantity (0 removes). replaces_dish_id swaps one dish for another atomically. Rejects dishes that break the user's diet or allergens, closed restaurants and other cities. Any change invalidates earlier previews.",
        "inputSchema": obj({
            "dish_id": ref("DishId"), "quantity": i(minimum=0, maximum=20, default=1),
            "mode": s(enum=["add", "set"], default="add"),
            "replaces_dish_id": ref("DishId"),
            "replace_cart": b(default=False, description="Empty a cart from another restaurant first. Only after the user agrees."),
        }, ["dish_id"]),
        "outputSchema": obj({"change": obj({"action": s(enum=["added", "updated", "removed", "replaced"]),
                                            "dish_id": ref("DishId"), "quantity": i(minimum=0),
                                            "replaced_dish_id": nullable(ref("DishId"))}, ["action", "dish_id", "quantity", "replaced_dish_id"]),
                             "cart": ref("Cart")}, ["change", "cart"]),
        "errors": ["VALIDATION_ERROR", "NOT_FOUND", "RESTAURANT_CLOSED", "OUT_OF_DELIVERY_AREA", "DIET_CONFLICT",
                   "ALLERGEN_CONFLICT", "CART_RESTAURANT_CONFLICT", "CART_LIMIT", "RATE_LIMITED"],
    },
    "view_cart": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
        "description": "Current cart with fresh prices, compatibility re-checks, subtotal, default-budget status and ETA.",
        "inputSchema": {"type": "object", "additionalProperties": False},
        "outputSchema": obj({"cart": ref("Cart")}, ["cart"]),
        "errors": ["RATE_LIMITED"],
    },
    "preview_order": {
        "mandated": "name; must return a confirmation id",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False},
        "description": "Re-checks the whole cart and prices it. Returns status=ready with a confirmation_id (single-use, 10-minute expiry, bound to this exact cart, total and address), or status=approval_required with no id when the total is above the default budget or above INR 2000. Show the preview to the user and get an explicit yes before place_order. Call again with acknowledge_* flags only after the user explicitly approves that specific condition.",
        "inputSchema": obj({
            "max_total_inr": i(minimum=1, maximum=1000000, description="Explicit cap the user stated for this order (hard limit)."),
            "acknowledge_over_budget": b(default=False, description="User explicitly approved exceeding their default budget."),
            "acknowledge_high_value": b(default=False, description="User explicitly approved a total above INR 2000 after being asked again."),
        }),
        "outputSchema": obj({
            "status": s(enum=["ready", "approval_required"]),
            "confirmation_id": nullable(ref("ConfirmationId")),
            "expires_at": nullable(s(format="date-time")),
            "cart_version": i(minimum=0),
            "restaurant": ref("RestaurantSummary"),
            "lines": arr(ref("CartLine"), minItems=1),
            "subtotal_inr": ref("Inr"), "delivery_fee_inr": {"const": 0}, "taxes_inr": {"const": 0}, "total_inr": ref("Inr"),
            "delivery": obj({"address_basis": s(enum=["profile_address", "city_centre_assumed"]), "address_label": s(),
                             "eta_minutes": i(minimum=0),
                             "eta_breakdown": obj({"prep_minutes": i(minimum=0), "distance_km": {"type": "number"},
                                                   "travel_minutes": i(minimum=0)}, ["prep_minutes", "distance_km", "travel_minutes"])},
                            ["address_basis", "address_label", "eta_minutes", "eta_breakdown"]),
            "budget": obj({"default_budget_inr": nullable(ref("Inr")), "explicit_max_total_inr": nullable(ref("Inr")),
                           "within_default_budget": nullable(b()), "high_value_threshold_inr": {"const": 2000}},
                          ["default_budget_inr", "explicit_max_total_inr", "within_default_budget", "high_value_threshold_inr"]),
            "required_approvals": arr(obj({"code": s(enum=["over_default_budget", "high_value_over_2000"]), "message": s()}, ["code", "message"])),
            "human_confirmation_required": {"const": True},
            "instructions": s(),
        }, ["status", "confirmation_id", "expires_at", "cart_version", "restaurant", "lines", "subtotal_inr", "delivery_fee_inr",
            "taxes_inr", "total_inr", "delivery", "budget", "required_approvals", "human_confirmation_required", "instructions"]),
        "errors": ["CART_EMPTY", "RESTAURANT_CLOSED", "OUT_OF_DELIVERY_AREA", "DIET_CONFLICT", "ALLERGEN_CONFLICT", "BUDGET_EXCEEDED", "RATE_LIMITED"],
    },
    "place_order": {
        "mandated": "name; must require a valid, unexpired confirmation id from preview_order",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
        "description": "Places the order for a confirmation_id returned by preview_order, only after the user explicitly said yes to that preview. Fails if the id is unknown, expired or superseded, or if the cart, profile or address changed after the preview. Calling again with an already-used id returns the original order (replayed=true) and never creates a second order.",
        "inputSchema": obj({"confirmation_id": ref("ConfirmationId")}, ["confirmation_id"]),
        "outputSchema": obj({"order": obj({
            "order_id": ref("OrderId"), "status": ref("OrderStatus"), "placed_at": s(format="date-time"),
            "restaurant": obj({"id": ref("RestaurantId"), "name": s()}, ["id", "name"]),
            "lines": arr(obj({"dish_id": ref("DishId"), "name": s(), "quantity": i(minimum=1), "unit_price_inr": ref("Inr")},
                             ["dish_id", "name", "quantity", "unit_price_inr"]), minItems=1),
            "total_inr": ref("Inr"), "eta_minutes": i(minimum=0), "estimated_delivery_at": s(format="date-time"),
            "delivery_address_label": s()},
            ["order_id", "status", "placed_at", "restaurant", "lines", "total_inr", "eta_minutes", "estimated_delivery_at", "delivery_address_label"]),
            "replayed": b(description="True when this confirmation had already been used: the original order is returned and no new order is created."),
            "cart_cleared": b()}, ["order", "replayed", "cart_cleared"]),
        "errors": ["VALIDATION_ERROR", "CONFIRMATION_NOT_FOUND", "CONFIRMATION_EXPIRED", "PREVIEW_STALE",
                   "RESTAURANT_CLOSED", "OUT_OF_DELIVERY_AREA", "DIET_CONFLICT", "ALLERGEN_CONFLICT", "RATE_LIMITED"],
    },
    "track_order": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
        "description": "Status and timeline of one of the user's orders (latest order if order_id is omitted).",
        "inputSchema": obj({"order_id": ref("OrderId")}),
        "outputSchema": obj({
            "order_id": ref("OrderId"), "status": ref("OrderStatus"),
            "status_history": arr(obj({"status": ref("OrderStatus"), "at": s(format="date-time")}, ["status", "at"]), minItems=1),
            "estimated_delivery_at": nullable(s(format="date-time")), "eta_minutes_remaining": nullable(i(minimum=0)),
            "cancellable": b(), "restaurant": obj({"id": ref("RestaurantId"), "name": s()}, ["id", "name"]),
            "total_inr": ref("Inr"), "simulated": {"const": True}},
            ["order_id", "status", "status_history", "estimated_delivery_at", "eta_minutes_remaining", "cancellable", "restaurant", "total_inr", "simulated"]),
        "errors": ["VALIDATION_ERROR", "NOT_FOUND", "RATE_LIMITED"],
    },
    "cancel_order": {
        "mandated": "name only",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True, "openWorldHint": False},
        "description": "Cancels one of the user's orders while it is PLACED or ACCEPTED. Repeating the call on a cancelled order returns its cancelled state.",
        "inputSchema": obj({"order_id": ref("OrderId"), "reason": s(maxLength=200)}, ["order_id"]),
        "outputSchema": obj({"order_id": ref("OrderId"), "status": {"const": "CANCELLED"}, "cancelled_at": s(format="date-time"),
                             "already_cancelled": b()}, ["order_id", "status", "cancelled_at", "already_cancelled"]),
        "errors": ["VALIDATION_ERROR", "NOT_FOUND", "CANCEL_NOT_ALLOWED", "RATE_LIMITED"],
    },
}

http = {
    "POST /api/eval/token": {
        "mandated": "path, method, request fields diet/allergens/city/budget, response {\"token\": \"...\"}, fresh user per call, token usable as MCP bearer",
        "requestSchema": obj({
            "diet": s(description="veg | jain | eggetarian | nonveg. Aliases normalised: non-veg, non_veg -> nonveg; egg -> eggetarian."),
            "allergens": arr(s(maxLength=40), maxItems=20, default=[]),
            "city": s(description="One of the six dataset cities, case-insensitive; aliases Bangalore, Bombay, New Delhi accepted."),
            "budget": nullable(i(minimum=1, maximum=100000, description="Default per-order budget in INR.")),
        }, ["diet", "city"]),
        "responses": {
            "201": obj({"token": s(pattern="^tg_[A-Za-z0-9_-]{40,}$")}, ["token"]),
            "400": obj({"error": obj({"code": {"const": "VALIDATION_ERROR"}, "message": s(), "details": {"type": "object"}}, ["code", "message"])}, ["error"]),
            "429": obj({"error": obj({"code": {"const": "RATE_LIMITED"}, "message": s()}, ["code", "message"])}, ["error"]),
        },
        "notes": ["No auth required (evaluation contract). Rate-limited per IP.", "Unknown allergen strings are kept and reported as unverified, never dropped.",
                  "Created user: is_eval=true, no password, profile from body, no address (city-centre ETA basis)."],
    },
    "POST /mcp": {
        "mandated": "path, Streamable HTTP, bearer token per user",
        "headers": {"Authorization": "Bearer <token> (required on every request)", "Accept": "application/json, text/event-stream",
                    "MCP-Protocol-Version": "2026-07-28 (modern) or legacy 2025-xx after initialize"},
        "responses": {"200": "JSON-RPC result (application/json)", "202": "accepted notification", "400": "malformed / header mismatch / unsupported version",
                      "401": "missing or invalid token, with WWW-Authenticate: Bearer", "403": "Origin header present and not allowed",
                      "405": "GET/DELETE (sessions and standalone SSE not supported)", "429": "rate limited"},
    },
}

examples = [
    {"name": "token-request", "schema": ["http", "POST /api/eval/token", "requestSchema"],
     "value": {"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500}},
    {"name": "token-response", "schema": ["http", "POST /api/eval/token", "responses", "201"],
     "value": {"token": "tg_" + "x" * 43}},
    {"name": "get_menu-input", "schema": ["tools", "get_menu", "inputSchema"], "value": {"restaurant_id": "R001"}},
    {"name": "add_to_cart-input-add", "schema": ["tools", "add_to_cart", "inputSchema"], "value": {"dish_id": "D0001", "quantity": 1}},
    {"name": "add_to_cart-input-make-it-two", "schema": ["tools", "add_to_cart", "inputSchema"], "value": {"dish_id": "D0001", "quantity": 2, "mode": "set"}},
    {"name": "add_to_cart-input-swap", "schema": ["tools", "add_to_cart", "inputSchema"], "value": {"dish_id": "D0008", "quantity": 1, "replaces_dish_id": "D0001"}},
    {"name": "preview_order-input", "schema": ["tools", "preview_order", "inputSchema"], "value": {"max_total_inr": 350}},
    {"name": "place_order-input", "schema": ["tools", "place_order", "inputSchema"], "value": {"confirmation_id": "cnf_" + "A" * 26}},
    {"name": "add_to_cart-output", "schema": ["tools", "add_to_cart", "outputSchema"], "value": {
        "change": {"action": "added", "dish_id": "D0001", "quantity": 1, "replaced_dish_id": None},
        "cart": {"cart_version": 1, "restaurant": {"id": "R001", "name": "Chaat Hub 1", "is_open": True},
                 "lines": [{"dish_id": "D0001", "name": "Mysore Masala Dosa", "unit_price_inr": 343, "quantity": 1, "line_total_inr": 343,
                            "veg_type": "veg", "recorded_allergens": [], "compatible": True, "issues": []}],
                 "item_count": 1, "subtotal_inr": 343, "default_budget_inr": 500, "within_default_budget": True, "eta_minutes": 43,
                 "warnings": []}}},
    {"name": "preview_order-output-approval-required", "schema": ["tools", "preview_order", "outputSchema"], "value": {
        "status": "approval_required", "confirmation_id": None, "expires_at": None, "cart_version": 3,
        "restaurant": {"id": "R001", "name": "Chaat Hub 1", "city": "Bengaluru", "cuisine": "South Indian", "rating": 4.7, "price_band": 2,
                       "is_open": True, "listed_hours": "10:00-23:00", "distance_km": 8.35, "summary": "South Indian restaurant in Bengaluru, rated 4.7."},
        "lines": [{"dish_id": "D0001", "name": "Mysore Masala Dosa", "unit_price_inr": 343, "quantity": 6, "line_total_inr": 2058,
                   "veg_type": "veg", "recorded_allergens": [], "compatible": True, "issues": []}],
        "subtotal_inr": 2058, "delivery_fee_inr": 0, "taxes_inr": 0, "total_inr": 2058,
        "delivery": {"address_basis": "city_centre_assumed", "address_label": "Bengaluru city centre (no address on profile)", "eta_minutes": 43,
                     "eta_breakdown": {"prep_minutes": 10, "distance_km": 8.35, "travel_minutes": 33}},
        "budget": {"default_budget_inr": 500, "explicit_max_total_inr": None, "within_default_budget": False, "high_value_threshold_inr": 2000},
        "required_approvals": [{"code": "over_default_budget", "message": "Total INR 2058 is above the default budget of INR 500."},
                               {"code": "high_value_over_2000", "message": "Total INR 2058 is above INR 2000; ask the user again."}],
        "human_confirmation_required": True,
        "instructions": "Ask the user to approve both conditions explicitly, then call preview_order again with acknowledge_over_budget=true and acknowledge_high_value=true."}},
    {"name": "error-allergen", "schema": ["$defs", "ToolError"], "value": {"error": {
        "code": "ALLERGEN_CONFLICT", "message": "D0010 Lemon Rice (Regular) records peanut, which is in your allergy list.",
        "retryable": False, "details": {"dish_id": "D0010", "allergens": ["peanut"]},
        "suggested_next_step": "Offer a compatible dish from search_restaurants or get_menu (compatible=true)."}}},
    {"name": "error-expired-confirmation", "schema": ["$defs", "ToolError"], "value": {"error": {
        "code": "CONFIRMATION_EXPIRED", "message": "This confirmation expired at 2026-12-24T10:15:00Z.", "retryable": False,
        "details": {"expired_at": "2026-12-24T10:15:00Z"},
        "suggested_next_step": "Call preview_order again and show the new preview to the user before placing."}}},
    {"name": "place_order-output-replayed", "schema": ["tools", "place_order", "outputSchema"], "value": {
        "order": {"order_id": "ord_7f3kQ2mZp9LxV1bN", "status": "ACCEPTED", "placed_at": "2026-12-24T10:06:00Z",
                  "restaurant": {"id": "R001", "name": "Chaat Hub 1"},
                  "lines": [{"dish_id": "D0001", "name": "Mysore Masala Dosa", "quantity": 1, "unit_price_inr": 343}],
                  "total_inr": 343, "eta_minutes": 43, "estimated_delivery_at": "2026-12-24T10:49:00Z",
                  "delivery_address_label": "Bengaluru city centre (no address on profile)"},
        "replayed": True, "cart_cleared": False}},
]

doc = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://twiggy-genie.example/schemas/r02-tool-schemas.json",
    "title": "Twiggy Genie MCP tool and HTTP contracts (R02 design, not yet implemented)",
    "about": {
        "status": "PROPOSED DESIGN - no production code exists yet.",
        "mandated_by_brief": ["8 tool names", "POST /api/eval/token request fields and {token} response", "preview_order returns a confirmation id",
                              "place_order requires a valid unexpired confirmation id", "/mcp with per-user bearer token", "typed input and output schemas"],
        "everything_else": "Proposed by this team (parameters, outputs, error codes).",
        "result_convention": "Success: structuredContent matching outputSchema plus the same JSON as one text content block. Business error: isError=true, no structuredContent, one text block holding a ToolError JSON. Protocol errors stay JSON-RPC errors.",
        "money": "All *_inr fields are whole rupees; internal storage is integer paise.",
        "example_values": "Dataset values are real (D0001 is Rs 343 at R001). ETA examples use the proposed model (Bengaluru assumed centre 12.9715,77.5877; haversine 8.35 km x 1.3 at 20 km/h = 33 min travel + 10 min prep = 43). Token, order and confirmation ids are placeholders.",
        "ids": "Original dataset ids R### and D#### are used unchanged.",
    },
    "$defs": defs,
    "error_codes": ERROR_CODES,
    "http": http,
    "tools": tools,
    "examples": examples,
}

out = sys.argv[1]
with open(out, "w") as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write("\n")
print("wrote", out)
