// Smoke test: health, public menu shape, and unauthenticated rejection.
// Usage: API_URL=http://localhost:8000 node scripts/smoke.mjs
const base = (process.env.API_URL || "http://localhost:8000").replace(/\/$/, "");

async function check(label, url, init, expectStatus) {
  const res = await fetch(`${base}${url}`, init);
  const body = await res.json().catch(() => null);
  const ok = res.status === expectStatus;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${res.status} (expected ${expectStatus})`);
  if (!ok) process.exitCode = 1;
  return body;
}

const health = await check("health", "/health", undefined, 200);
if (health?.status !== "ok") { console.log("FAIL health body"); process.exitCode = 1; }

const menu = await check("public menu", "/api/menu?limit=2", undefined, 200);
if (!Array.isArray(menu?.items) || !("totalPages" in (menu ?? {}))) {
  console.log("FAIL menu body shape"); process.exitCode = 1;
}

await check("invalid item id", "/api/menu/nope", undefined, 400);
await check("protected without token", "/api/orders/my", undefined, 401);
await check("protected with bad token", "/api/orders/my", { headers: { Authorization: "Bearer invalid" } }, 401);
console.log("Smoke test finished.");
