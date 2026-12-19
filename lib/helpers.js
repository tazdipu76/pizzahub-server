import { ObjectId } from "mongodb";

export const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Better Auth stores user _id as ObjectId; JWT sub / API ids are strings.
// Match both forms so updates never silently miss.
export function userFilter(id) {
  const s = String(id);
  return ObjectId.isValid(s) ? { $or: [{ _id: new ObjectId(s) }, { _id: s }] } : { _id: s };
}

export function parseObjectId(value) {
  if (!value || !ObjectId.isValid(String(value))) return null;
  return new ObjectId(String(value));
}

export function pagination(query, maxLimit = 50) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || 12));
  return { page, limit, skip: (page - 1) * limit };
}

export function pageMeta(total, page, limit) {
  return { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

// Role/subscription defaults for accounts created before additionalFields existed.
export function normalizeUser(user) {
  if (!user) return null;
  const { password, ...safe } = user;
  return {
    ...safe,
    role: safe.role || "customer",
    subscriptionPlan: safe.subscriptionPlan || "free",
    lifetimePremium: Boolean(safe.lifetimePremium),
    premiumPurchasedAt: safe.premiumPurchasedAt || null,
    isBlocked: Boolean(safe.isBlocked),
    favorites: Array.isArray(safe.favorites) ? safe.favorites : [],
  };
}

export function isPremiumActive(user) {
  if (!user) return false;
  // Lifetime Premium (one-time payment) never expires and is never downgraded.
  if (user.lifetimePremium || user.premiumPurchasedAt) return true;
  if (user.subscriptionPlan !== "premium") return false;
  // Legacy recurring grants (pre-lifetime model) keep their expiry semantics
  // until they lapse; they are never deleted or downgraded by this refactor.
  const exp = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null;
  return !exp || exp.getTime() > Date.now();
}

export function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
