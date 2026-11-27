// CSV import: "team name | kills | placement points | total points".
// action "parse": Groq reads the file (any separator, header or not) into rows, matching
//   team names to the ones already in the table; the server then checks the numbers.
// action "apply": writes checked rows either as one match (added to the standings) or as
//   the whole overall table.
import Groq from "groq-sdk";
import { KEYS, PLACEMENT_POINTS, authorized, cleanStandings, cleanWinner, configured, load, norm, ranked, save } from "./_store.js";

const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const MAX_CSV = 100_000;

const PROMPT = `You convert a tournament points file into JSON.
Each line of the file is one team with: team name, kills, placement points, total points.
Columns may be separated by commas, pipes, tabs or semicolons, and the file may have a header row, quotes, extra spaces, blank lines or extra columns.

Return only this JSON object:
{"rows":[{"team":string,"kills":integer,"placement_points":integer,"total_points":integer}],"notes":[string]}

Rules:
- One row per team, in the same order as the file. Skip header and blank lines.
- Copy every number exactly as written. Do not calculate, correct or fill in numbers.
- If a team name clearly refers to one of the existing team names given (different case, spacing, punctuation or a clan tag), use the existing spelling. Otherwise keep the name from the file.
- If a value is missing or unreadable, use 0 and say so in notes.`;

const int = v => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : NaN);

// Normalise rows and collect problems. Errors block applying; warnings are shown in the preview.
function check(rawRows, mode, existing) {
  const errors = [], warnings = [];
  const rows = (Array.isArray(rawRows) ? rawRows : []).map(r => ({
    team: String((r && r.team) || "").trim().slice(0, 40),
    kills: int(r && r.kills),
    placement_points: int(r && r.placement_points),
    total_points: int(r && r.total_points),
  }));
  if (!rows.length) errors.push("No rows found in the file.");
  if (rows.length > 16) errors.push(`${rows.length} teams found; the table holds 16.`);
  rows.forEach((r, i) => {
    const at = `Row ${i + 1} (${r.team || "no name"})`;
    if (!r.team) errors.push(`${at}: missing team name.`);
    for (const k of ["kills", "placement_points", "total_points"]) {
      if (!Number.isInteger(r[k]) || r[k] < 0) errors.push(`${at}: ${k.replace("_", " ")} is not a whole number.`);
    }
    if (r.kills + r.placement_points !== r.total_points) {
      warnings.push(`${at}: total ${r.total_points} ≠ kills ${r.kills} + placement ${r.placement_points}. Totals are recalculated from kills + placement.`);
    }
    if (mode === "match" && !PLACEMENT_POINTS.concat(0).includes(r.placement_points)) {
      errors.push(`${at}: ${r.placement_points} is not a valid placement score (10, 6, 5, 4, 3, 2, 1 or 0).`);
    }
    if (existing.length && r.team && !existing.some(n => norm(n) === norm(r.team))) {
      warnings.push(`${at}: new team, not in the current table.`);
    }
  });
  const seen = new Set();
  rows.forEach(r => { if (seen.has(norm(r.team))) errors.push(`${r.team} appears twice.`); seen.add(norm(r.team)); });
  if (mode === "match") {
    // each placement score belongs to one finishing position (1 point to two: 7th and 8th)
    const limits = { 10: 1, 6: 1, 5: 1, 4: 1, 3: 1, 2: 1, 1: 2 };
    for (const [pts, max] of Object.entries(limits)) {
      const count = rows.filter(r => r.placement_points === Number(pts)).length;
      if (count > max) warnings.push(`${count} teams have ${pts} placement points; only ${max} should.`);
    }
    if (!rows.some(r => r.placement_points === 10)) warnings.push("No team has 10 placement points, so no chicken dinner or winner graphic for this match.");
  }
  return { rows, errors, warnings };
}

async function parse(csv, existing) {
  const groq = new Groq();
  const completion = await groq.chat.completions.create({
    model: MODEL,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: PROMPT },
      { role: "user", content: `Existing team names: ${existing.length ? existing.join(", ") : "(none yet)"}\n\nFile:\n${csv}` },
    ],
  });
  const text = completion.choices[0]?.message?.content || "";
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Groq did not return valid JSON. Try again or check the file.");
  }
}

async function applyMatch(match, rows, replace) {
  const standings = await load(KEYS.standings, { teams: [] });
  const matches = await load(KEYS.matches, {});
  const teams = standings.teams.filter(t => t.name);
  const find = name => teams.find(t => norm(t.name) === norm(name));

  if (matches[match] && !replace) return { conflict: `Match ${match} is already imported.` };
  const add = (list, sign) => list.forEach(r => {
    const t = find(r.team);
    if (!t) return;
    t.place = Math.max(0, t.place + sign * r.placement_points);
    t.fin = Math.max(0, t.fin + sign * r.kills);
    if (r.placement_points === 10) t.wwcd = Math.max(0, t.wwcd + sign);
  });
  if (matches[match]) add(matches[match], -1);

  for (const r of rows) {
    if (find(r.team)) continue;
    if (teams.length >= 16) throw new Error(`Table is full (16 teams); cannot add ${r.team}.`);
    teams.push({ name: r.team, wwcd: 0, place: 0, fin: 0, last: 0 });
  }
  add(rows, 1);

  // finishing position for the last-match tie-breaker: by placement points, file order within equal points
  const order = rows.map((r, i) => ({ r, i })).sort((a, b) => b.r.placement_points - a.r.placement_points || a.i - b.i);
  matches[match] = order.map(({ r }, pos) => ({ team: find(r.team).name, kills: r.kills, placement_points: r.placement_points, position: pos + 1 }));
  const latest = matches[Math.max(...Object.keys(matches).map(Number))];
  teams.forEach(t => { const x = latest.find(e => norm(e.team) === norm(t.name)); t.last = x ? x.position : 0; });

  await save(KEYS.standings, cleanStandings({ teams }));
  await save(KEYS.matches, matches);
  const first = rows.find(r => r.placement_points === 10);
  if (first) {
    await save(KEYS.winner, cleanWinner({ tag: `MATCH ${match} WINNER`, team: find(first.team).name, finishes: first.kills, place: 10 }));
  }
}

// Overall file has no chicken dinners or last-match placement, so keep those from the current table.
async function applyOverall(rows) {
  const prev = (await load(KEYS.standings, { teams: [] })).teams;
  const old = name => prev.find(t => norm(t.name) === norm(name)) || {};
  await save(KEYS.standings, cleanStandings({
    teams: rows.map(r => ({ name: r.team, fin: r.kills, place: r.placement_points, wwcd: old(r.team).wwcd, last: old(r.team).last })),
  }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!configured()) return res.status(503).json({ error: "Storage is not connected" });
  if (!authorized(req)) return res.status(401).json({ error: "Wrong password" });

  const { action, mode, csv, rows, match, replace } = req.body || {};
  if (mode !== "match" && mode !== "overall") return res.status(400).json({ error: "mode must be match or overall" });
  const existing = (await load(KEYS.standings, { teams: [] })).teams.map(t => t.name).filter(Boolean);

  try {
    if (action === "parse") {
      if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: "GROQ_API_KEY is not set" });
      if (typeof csv !== "string" || !csv.trim()) return res.status(400).json({ error: "The file is empty" });
      if (csv.length > MAX_CSV) return res.status(413).json({ error: "The file is too large" });
      const out = await parse(csv, existing);
      const result = check(out.rows, mode, existing);
      const notes = (Array.isArray(out.notes) ? out.notes : []).map(String).filter(Boolean);
      return res.status(200).json({ ...result, warnings: notes.concat(result.warnings) });
    }

    if (action === "apply") {
      const { rows: clean, errors } = check(rows, mode, existing);
      if (errors.length) return res.status(400).json({ error: errors.join(" ") });
      if (mode === "match") {
        if (!Number.isInteger(match) || match < 1) return res.status(400).json({ error: "Enter the match number" });
        const out = await applyMatch(match, clean, replace === true);
        if (out && out.conflict) return res.status(409).json({ error: out.conflict });
      } else {
        await applyOverall(clean);
      }
      const [standings, winner] = await Promise.all([load(KEYS.standings, { teams: [] }), load(KEYS.winner, null)]);
      return res.status(200).json({ standings: ranked(standings.teams), winner });
    }

    return res.status(400).json({ error: "action must be parse or apply" });
  } catch (e) {
    if (e instanceof Groq.AuthenticationError) return res.status(502).json({ error: "GROQ_API_KEY is invalid" });
    if (e instanceof Groq.RateLimitError) return res.status(429).json({ error: "Groq is rate limited, try again in a moment" });
    if (e instanceof Groq.APIError) return res.status(502).json({ error: `Groq error ${e.status}: ${e.message}` });
    return res.status(500).json({ error: e.message });
  }
}
