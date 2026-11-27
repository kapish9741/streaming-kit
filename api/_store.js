// Shared data layer for the broadcast graphics. Files starting with "_" are not routes on Vercel.
// Storage is Upstash Redis over its REST API (Vercel Marketplace sets these env vars).
import { timingSafeEqual } from "node:crypto";

export const KEYS = { standings: "cct:standings", winner: "cct:winner", matches: "cct:matches" };

// Placement points for 1st..8th; 9th-16th score 0. Each finish (kill) is 1 point.
export const PLACEMENT_POINTS = [10, 6, 5, 4, 3, 2, 1, 1];

const url = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
export const configured = () => Boolean(url() && token());

async function redis(cmd) {
  const r = await fetch(url(), {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}` },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error(`redis ${r.status}`);
  return (await r.json()).result;
}

export async function load(key, fallback) {
  const raw = await redis(["GET", key]);
  return raw ? JSON.parse(raw) : fallback;
}

export async function save(key, value) {
  await redis(["SET", key, JSON.stringify(value)]);
  return value;
}

export function authorized(req) {
  const want = Buffer.from(process.env.ADMIN_PASSWORD || "");
  const got = Buffer.from(String(req.headers["x-admin-password"] || ""));
  return want.length > 0 && want.length === got.length && timingSafeEqual(want, got);
}

export const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const int = v => Math.max(0, Math.min(9999, Math.trunc(Number(v)) || 0));
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const stamp = () => new Date().toISOString();

export function cleanStandings(body) {
  if (!body || !Array.isArray(body.teams)) return null;
  return {
    teams: body.teams.slice(0, 16).map(t => ({
      name: text(t && t.name, 40),
      wwcd: int(t && t.wwcd),
      place: int(t && t.place),
      fin: int(t && t.fin),
      last: int(t && t.last), // placement in the most recent match, 0 = unknown
    })),
    updatedAt: stamp(),
  };
}

export function cleanWinner(body) {
  if (!body || typeof body !== "object") return null;
  const finishes = int(body.finishes), place = int(body.place);
  return {
    tag: text(body.tag, 40) || "MATCH WINNER",
    team: text(body.team, 40),
    finishes, place, total: finishes + place,
    updatedAt: stamp(),
  };
}

// Tournament ranking (same order as the graphic): total, then chicken dinners, placement
// points, finish points, then placement in the most recent match (unknown sorts last).
export function ranked(teams) {
  const last = t => t.last || 99;
  return teams
    .filter(t => t.name)
    .map(t => ({ ...t, total: t.place + t.fin }))
    .sort((a, b) => b.total - a.total || b.wwcd - a.wwcd || b.place - a.place || b.fin - a.fin || last(a) - last(b));
}

// GET is public (OBS reads it); PUT needs the admin password.
export function tableHandler(key, clean, empty, store = data => save(key, data)) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (!configured()) return res.status(503).json({ error: "Storage is not connected" });
    if (req.method === "GET") return res.status(200).json(await load(key, empty));
    if (req.method === "PUT") {
      if (!authorized(req)) return res.status(401).json({ error: "Wrong password" });
      const data = clean(req.body);
      if (!data) return res.status(400).json({ error: "Invalid body" });
      return res.status(200).json(await store(data));
    }
    res.setHeader("Allow", "GET, PUT");
    return res.status(405).json({ error: "Method not allowed" });
  };
}
