// CSV import: "team name | placement points | kill points | total points".
// action "parse": reads the file (comma, pipe, tab or semicolon; header optional) into rows,
//   matching team names to the ones already in the table; the server then checks the numbers.
// action "apply": writes checked rows either as one match (added to the standings) or as
//   the whole overall table.
import { KEYS, PLACEMENT_POINTS, cleanStandings, cleanWinner, configured, load, norm, ranked, save } from "./_store.js";

const MAX_CSV = 100_000;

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
    if (mode === "match" && Number.isInteger(r.placement_points) && !PLACEMENT_POINTS.concat(0).includes(r.placement_points)) {
      warnings.push(`${at}: ${r.placement_points} is not a usual placement score (10, 6, 5, 4, 3, 2, 1 or 0).`);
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
    if (!rows.some(r => r.placement_points === 10)) warnings.push("No team has 10 placement points, so no chicken dinner this match; the winner graphic shows the team with the most placement points.");
  }
  return { rows, errors, warnings };
}

// Split one line on the given separator, honouring double-quoted cells.
function cells(line, sep) {
  const out = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

// Columns: team name, placement points, kill points, total points. Lines whose numbers
// don't read (a header row) are skipped; names matching an existing team take its spelling.
function parse(csv, existing) {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter(l => l.trim());
  const sep = ["|", "\t", ";", ","].find(s => lines.some(l => l.includes(s))) || ",";
  const notes = [], rows = [];
  const num = v => (/^-?\d+$/.test(v) ? Number(v) : NaN);
  for (const line of lines) {
    const [team = "", place = "", kills = "", total = ""] = cells(line, sep);
    if (!rows.length && Number.isNaN(num(place)) && Number.isNaN(num(kills))) continue; // header
    if (!team && !place && !kills) continue;
    const known = existing.find(n => norm(n) === norm(team));
    rows.push({ team: known || team, placement_points: num(place), kills: num(kills), total_points: total === "" ? NaN : num(total) });
  }
  rows.forEach(r => {
    if (Number.isNaN(r.total_points) && Number.isInteger(r.kills) && Number.isInteger(r.placement_points)) {
      r.total_points = r.kills + r.placement_points;
      notes.push(`${r.team}: no total in the file, using placement + kills.`);
    }
  });
  return { rows, notes };
}

// Match winner: most placement points, then most kills, then first in the file.
const matchWinner = rows => rows.reduce((best, r) =>
  !best || r.placement_points > best.placement_points || (r.placement_points === best.placement_points && r.kills > best.kills) ? r : best, null);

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
  const first = matchWinner(rows);
  await save(KEYS.winner, cleanWinner({ tag: `MATCH ${match} WINNER`, team: find(first.team).name, finishes: first.kills, place: first.placement_points }));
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

  const { action, mode, csv, rows, match, replace } = req.body || {};
  if (mode !== "match" && mode !== "overall") return res.status(400).json({ error: "mode must be match or overall" });
  const existing = (await load(KEYS.standings, { teams: [] })).teams.map(t => t.name).filter(Boolean);

  try {
    if (action === "parse") {
      if (typeof csv !== "string" || !csv.trim()) return res.status(400).json({ error: "The file is empty" });
      if (csv.length > MAX_CSV) return res.status(413).json({ error: "The file is too large" });
      const out = parse(csv, existing);
      const result = check(out.rows, mode, existing);
      const nextMatch = Math.max(0, ...Object.keys(await load(KEYS.matches, {})).map(Number)) + 1;
      return res.status(200).json({ ...result, warnings: out.notes.concat(result.warnings), nextMatch });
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
    return res.status(500).json({ error: e.message });
  }
}
