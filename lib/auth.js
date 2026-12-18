import { createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import { getDb } from "./db.js";
import { asyncHandler, isPremiumActive, normalizeUser } from "./helpers.js";

// Better Auth lives ONLY in Next.js. Express only verifies its JWTs via JWKS.
// Defaults: the installed Better Auth JWT plugin signs iss/aud = baseURL origin
// (see better-auth/dist/plugins/jwt/sign.mjs), so deriving the origin from the
// JWKS URL matches unless AUTH_ISSUER/AUTH_AUDIENCE are explicitly configured.
const jwksUrl =
  process.env.AUTH_JWKS_URL ||
  `${(process.env.CLIENT_URL || process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "")}/api/auth/jwks`;
let JWKS;
function getJwks() {
  if (!JWKS) JWKS = createRemoteJWKSet(new URL(jwksUrl));
  return JWKS;
}
function verifyOptions() {
  const origin = new URL(jwksUrl).origin;
  const opts = {
    issuer: process.env.AUTH_ISSUER || origin,
    audience: process.env.AUTH_AUDIENCE || origin,
  };
  // Better Auth's JWT plugin signs with EdDSA by default; pin it unless configured.
  opts.algorithms = (process.env.AUTH_JWT_ALGORITHM || "EdDSA")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return opts;
}

export const authenticateJWT = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ error: "Missing Bearer token" });
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(), verifyOptions()));
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
  if (!payload.sub) return res.status(401).json({ error: "Token has no subject" });

  const db = await getDb();
  // Better Auth mongo adapter stores _id as an ObjectId while JWT `sub` is
  // its string form — match both (verified against the live database).
  const sub = String(payload.sub);
  const candidates = ObjectId.isValid(sub) ? [{ _id: new ObjectId(sub) }, { _id: sub }] : [{ _id: sub }];
  let raw = await db.collection("user").findOne({ $or: candidates });
  if (!raw && payload.email) raw = await db.collection("user").findOne({ email: payload.email });
  if (!raw) return res.status(401).json({ error: "User not found" });
  const user = normalizeUser(raw);
  if (user.isBlocked) return res.status(403).json({ error: "Account is blocked" });

  user.effectivePlan = isPremiumActive(user) ? "premium" : "free";
  req.user = user;
  req.userId = String(user._id);
  req.jwtPayload = payload;
  next();
});

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Unauthenticated" });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Forbidden for this role" });
    }
    next();
  };
}
export const requireCustomer = requireRole("customer");
export const requireVendor = requireRole("vendor");
export const requireAdmin = requireRole("admin");

export function requirePremium(req, res, next) {
  if (req.user?.role !== "vendor") return res.status(403).json({ error: "Vendor only" });
  if (!isPremiumActive(req.user)) {
    return res.status(403).json({ error: "Premium subscription required", code: "PREMIUM_REQUIRED" });
  }
  next();
}
