// Shared data layer for the broadcast graphics. Files starting with "_" are not routes on Vercel.
// Storage is Upstash Redis over its REST API (Vercel Marketplace sets these env vars).
import { timingSafeEqual } from "node:crypto";

export const KEYS = { standings: "cct:standings", winner: "cct:winner", matches: "cct:matches", roster: "cct:roster" };

// Placement points for 1st..8th; 9th-16th score 0. Each finish (kill) is 1 point.
export const PLACEMENT_POINTS = [10, 6, 5, 4, 3, 2, 1, 1];
export const placementPoints = placement => PLACEMENT_POINTS[placement - 1] || 0;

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

export function cleanRoster(body) {
  if (!body || !Array.isArray(body.teams)) return null;
  return {
    teams: body.teams.slice(0, 16)
      .map(t => ({
        name: text(t && t.name, 40),
        players: (Array.isArray(t && t.players) ? t.players : []).map(p => text(p, 30)).filter(Boolean).slice(0, 8),
      }))
      .filter(t => t.name),
    updatedAt: stamp(),
  };
}

// How many in-game names two player lists share.
export const overlap = (a, b) => { const s = new Set(a.map(norm)); return b.filter(p => s.has(norm(p))).length; };

// Rename teams everywhere their name is stored: standings, match log, winner graphic.
export async function renameTeams(pairs) {
  const to = new Map(pairs.map(([from, name]) => [norm(from), name]));
  const r = name => to.get(norm(name)) ?? name;
  const [standings, matches, winner] = await Promise.all([
    load(KEYS.standings, { teams: [] }), load(KEYS.matches, {}), load(KEYS.winner, null),
  ]);
  standings.teams.forEach(t => { t.name = r(t.name); });
  Object.values(matches).forEach(rows => rows.forEach(x => { x.team = r(x.team); }));
  await save(KEYS.standings, standings);
  await save(KEYS.matches, matches);
  if (winner) await save(KEYS.winner, { ...winner, team: r(winner.team) });
}

// Save a new roster. A team that shares players with an old roster team that is no
// longer listed (e.g. a placeholder "TEAM 03") takes over its points under the new name.
export async function applyRoster(roster) {
  const old = (await load(KEYS.roster, { teams: [] })).teams;
  const listed = new Set(roster.teams.map(t => norm(t.name)));
  const renames = [];
  for (const t of roster.teams) {
    if (old.some(o => norm(o.name) === norm(t.name))) continue;
    let best = null, most = 0;
    for (const o of old) {
      const k = overlap(o.players, t.players);
      if (k > most && !listed.has(norm(o.name)) && !renames.some(([from]) => from === o.name)) { best = o; most = k; }
    }
    if (best) renames.push([best.name, t.name]);
  }
  if (renames.length) await renameTeams(renames);
  await save(KEYS.roster, roster);
  await seedStandings(roster);
  return { ...roster, renamed: renames.map(([from, to]) => ({ from, to })) };
}

// Make sure every roster team has a row in the standings (with 0 points).
export async function seedStandings(roster) {
  const standings = await load(KEYS.standings, { teams: [] });
  const teams = standings.teams.filter(t => t.name);
  const have = new Set(teams.map(t => norm(t.name)));
  for (const r of roster.teams) {
    if (teams.length < 16 && !have.has(norm(r.name))) teams.push({ name: r.name, wwcd: 0, place: 0, fin: 0, last: 0 });
  }
  return save(KEYS.standings, cleanStandings({ teams }));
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
