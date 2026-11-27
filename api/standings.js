// Points table store. GET is public (the OBS graphic reads it); PUT needs ADMIN_PASSWORD.
// Storage is Upstash Redis over its REST API (Vercel Marketplace sets these env vars).
import { timingSafeEqual } from "node:crypto";

const KEY = "cct:standings";
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function redis(cmd) {
  const r = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error(`redis ${r.status}`);
  return (await r.json()).result;
}

function authorized(req) {
  const want = Buffer.from(process.env.ADMIN_PASSWORD || "");
  const got = Buffer.from(String(req.headers["x-admin-password"] || ""));
  return want.length > 0 && want.length === got.length && timingSafeEqual(want, got);
}

const int = v => Math.max(0, Math.min(9999, Math.trunc(Number(v)) || 0));

function clean(body) {
  const teams = body && Array.isArray(body.teams) ? body.teams.slice(0, 16) : null;
  if (!teams) return null;
  return {
    teams: teams.map(t => ({
      name: String((t && t.name) || "").trim().slice(0, 40),
      wwcd: int(t && t.wwcd),
      place: int(t && t.place),
      fin: int(t && t.fin),
    })),
    updatedAt: new Date().toISOString(),
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!url || !token) return res.status(503).json({ error: "Storage is not connected" });

  if (req.method === "GET") {
    const raw = await redis(["GET", KEY]);
    return res.status(200).json(raw ? JSON.parse(raw) : { teams: [] });
  }
  if (req.method === "PUT") {
    if (!authorized(req)) return res.status(401).json({ error: "Wrong password" });
    const data = clean(req.body);
    if (!data) return res.status(400).json({ error: "Expected { teams: [...] }" });
    await redis(["SET", KEY, JSON.stringify(data)]);
    return res.status(200).json(data);
  }
  res.setHeader("Allow", "GET, PUT");
  return res.status(405).json({ error: "Method not allowed" });
}
