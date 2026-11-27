// AI scorekeeper. The operator sends a message plus screenshots; Claude reads them and
// updates the standings / winner tables through the tools below. The client keeps the
// conversation (`history`) and sends it back each turn; images are stored with the
// Files API so the history only carries file ids.
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import {
  KEYS, applyRoster, authorized, cleanRoster, cleanStandings, cleanWinner, configured, load, norm, overlap,
  placementPoints, ranked, save,
} from "./_store.js";

const MAX_STEPS = 12;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const SYSTEM = `You keep score for a BGMI (battlegrounds) college tournament broadcast. The operator sends you screenshots and messages; you keep two tables up to date with your tools, and the on-air graphics read those tables live.

Tables:
- Roster: each team's name and its players' in-game names (IGNs).
- Overall standings: up to 16 teams, each with WWCD (chicken dinners), place points, finish points, and placement in the most recent match. Total = place + finish points. Ranking is computed automatically.
- Match winner: the team shown on the "MATCH N WINNER" graphic, with that match's finishes, place points and total.

Scoring rules:
- Placement points: 1st 10, 2nd 6, 3rd 5, 4th 4, 5th 3, 6th 2, 7th-8th 1, 9th-16th 0.
- Finish points: 1 point per kill.
- The 1st-place team gets 1 chicken dinner (WWCD).
- Ranking: total points, then tie-breakers in order: total chicken dinners, accumulated placement points, accumulated finish points, placement in the most recent match.

How to work:
- Call get_tables first so you know the roster, the current team names and which matches are already applied.
- Result screenshots may show team names, players' IGNs, or both. For each squad pass the team name if one is shown (otherwise an empty string) and every player IGN you can read. A squad's finishes are the sum of its players' kills. When an IGN is clearly a roster player (cut off, clan tag, odd characters), spell it exactly as in the roster.
- The server maps each squad to a roster team by name or by its players. A squad it cannot map becomes a new placeholder team (TEAM 01, TEAM 02, ...) with those players, so the same squad lands on the same team in later matches. Name any new teams and their players in your reply.
- When the operator gives the real team names and IGNs, save them with set_roster (it replaces the whole roster, so include every team). Placeholder teams that share players with a new team are renamed to it automatically, keeping their points.
- A per-match result screenshot (team placements and kills for one match) goes through add_match_results. It adds to the overall table and updates the winner graphic. Pass each team's placement and finishes; the server works out points.
- A screenshot of an overall points table that already has totals goes through set_standings, which replaces the whole table.
- Use set_winner only when the operator asks to change the winner graphic directly.
- Match a team in a screenshot to an existing team when it is clearly the same team (case, spacing, tags like [ABC], small OCR differences). Use the existing spelling.
- If the match number is not in the image or message, ask for it. If a number or name is unreadable, ask instead of guessing. Never invent results.
- If a match was already applied, ask the operator before replacing it.
- After applying, reply in a few short lines: what changed and the new top 3. Plain text, no tables.`;

const TOOLS = [
  {
    name: "get_tables",
    description: "Read the roster (teams and player IGNs), the current overall standings (ranked, with totals), the winner graphic, and which match numbers have already been applied.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    name: "add_match_results",
    description: "Apply one match's results. Maps each squad to a roster team by name or players (creating a placeholder team for unknown squads), adds place points, finishes and WWCD to the overall standings, records the match so it is not applied twice, and sets the winner graphic to the 1st-place team. 16 teams max.",
    input_schema: {
      type: "object",
      properties: {
        match: { type: "integer", description: "Match number, e.g. 3" },
        results: {
          type: "array",
          description: "One entry per team in the screenshot.",
          items: {
            type: "object",
            properties: {
              team: { type: "string", description: "Team name if the screenshot shows one, otherwise empty" },
              players: { type: "array", items: { type: "string" }, description: "Player IGNs in this squad that you can read" },
              placement: { type: "integer", description: "Finishing position, 1 = winner" },
              finishes: { type: "integer", description: "Squad's total kills in this match" },
            },
            required: ["team", "players", "placement", "finishes"],
            additionalProperties: false,
          },
        },
        replace: { type: "boolean", description: "True only when the operator confirmed replacing an already-applied match." },
      },
      required: ["match", "results", "replace"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "set_standings",
    description: "Replace the whole overall standings table (use for screenshots of a full points table). Totals are computed from place + fin. Each team's most-recent-match placement is kept.",
    input_schema: {
      type: "object",
      properties: {
        teams: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              wwcd: { type: "integer" },
              place: { type: "integer", description: "Total placement points" },
              fin: { type: "integer", description: "Total finish points" },
            },
            required: ["name", "wwcd", "place", "fin"],
            additionalProperties: false,
          },
        },
      },
      required: ["teams"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "set_roster",
    description: "Replace the roster: every team's name and its players' in-game names. A team sharing players with a placeholder team takes over its name and points; teams not yet in the standings are added with 0 points.",
    input_schema: {
      type: "object",
      properties: {
        teams: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              players: { type: "array", items: { type: "string" }, description: "In-game names" },
            },
            required: ["name", "players"],
            additionalProperties: false,
          },
        },
      },
      required: ["teams"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "set_winner",
    description: "Set the match winner graphic directly.",
    input_schema: {
      type: "object",
      properties: {
        tag: { type: "string", description: 'Banner text, e.g. "MATCH 3 WINNER"' },
        team: { type: "string" },
        finishes: { type: "integer" },
        place: { type: "integer", description: "Placement points" },
      },
      required: ["tag", "team", "finishes", "place"],
      additionalProperties: false,
    },
    strict: true,
  },
];

async function snapshot() {
  const [roster, standings, winner, matches] = await Promise.all([
    load(KEYS.roster, { teams: [] }),
    load(KEYS.standings, { teams: [] }),
    load(KEYS.winner, null),
    load(KEYS.matches, {}),
  ]);
  return { roster: roster.teams, standings: ranked(standings.teams), winner, matches_applied: Object.keys(matches).map(Number) };
}

// Map each squad to a roster team: by team name, then by shared players, else a new team
// (named from the screenshot, or a placeholder "TEAM NN"). Mutates `roster`.
function resolveTeams(results, roster) {
  const taken = new Set(roster.map(t => norm(t.name)));
  const placeholder = () => {
    for (let i = 1; ; i++) {
      const name = "TEAM " + String(i).padStart(2, "0");
      if (!taken.has(norm(name))) return name;
    }
  };
  const created = [];
  const rows = results.map(r => {
    const name = r.team.trim(), players = r.players.map(p => p.trim()).filter(Boolean);
    let team = name && roster.find(t => norm(t.name) === norm(name));
    if (!team && players.length) {
      let most = 0;
      for (const t of roster) {
        const k = overlap(t.players, players);
        if (k > most) { most = k; team = t; }
      }
    }
    if (!team) {
      if (!name && !players.length) throw new Error(`placement ${r.placement}: give a team name or player IGNs`);
      if (roster.length >= 16) throw new Error(`Roster is full (16 teams); cannot add ${name || players.join(", ")}`);
      team = { name: name.slice(0, 40) || placeholder(), players: [] };
      taken.add(norm(team.name));
      roster.push(team);
      created.push(team);
    }
    // remember IGNs not yet on any team (new squads, subs)
    for (const p of players) {
      if (!roster.some(t => t.players.some(q => norm(q) === norm(p)))) team.players.push(p);
    }
    return { team: team.name, placement: r.placement, finishes: r.finishes };
  });
  return { rows, created };
}

async function addMatchResults({ match, results: squads, replace }) {
  if (!Number.isInteger(match) || match < 1) throw new Error("match must be a positive integer");
  if (!squads.length) throw new Error("results is empty");
  const rosterDoc = await load(KEYS.roster, { teams: [] });
  const roster = rosterDoc.teams;
  const { rows: results, created } = resolveTeams(squads, roster);
  const places = results.map(r => r.placement);
  if (places.some(p => !Number.isInteger(p) || p < 1) || new Set(places).size !== places.length) {
    throw new Error("placements must be unique positive integers");
  }
  if (results.some(r => !Number.isInteger(r.finishes) || r.finishes < 0)) throw new Error("finishes must be non-negative integers");
  if (new Set(results.map(r => norm(r.team))).size !== results.length) {
    throw new Error("two squads mapped to the same team: " + results.map(r => r.team).join(", "));
  }

  const standings = await load(KEYS.standings, { teams: [] });
  const matches = await load(KEYS.matches, {});
  const teams = standings.teams.filter(t => t.name);
  const find = name => teams.find(t => norm(t.name) === norm(name));

  const apply = (rows, sign) => rows.forEach(r => {
    const t = find(r.team);
    t.place += sign * placementPoints(r.placement);
    t.fin += sign * r.finishes;
    if (r.placement === 1) t.wwcd += sign;
  });

  if (matches[match]) {
    if (!replace) throw new Error(`Match ${match} is already applied. Ask the operator before replacing it.`);
    apply(matches[match].filter(r => find(r.team)), -1);
  }
  const added = [];
  for (const r of results) {
    if (find(r.team)) continue;
    if (teams.length >= 16) throw new Error(`Table is full (16 teams); no team matches "${r.team}". Existing: ${teams.map(t => t.name).join(", ")}`);
    const named = roster.find(t => norm(t.name) === norm(r.team));
    teams.push({ name: named ? named.name : r.team.trim().slice(0, 40), wwcd: 0, place: 0, fin: 0, last: 0 });
    added.push(r.team);
  }
  apply(results, 1);
  teams.forEach(t => { t.place = Math.max(0, t.place); t.fin = Math.max(0, t.fin); t.wwcd = Math.max(0, t.wwcd); });

  matches[match] = results.map(r => ({ team: find(r.team).name, placement: r.placement, finishes: r.finishes }));
  // tie-breaker: placement in the most recent (highest-numbered) match
  const latest = matches[Math.max(...Object.keys(matches).map(Number))];
  teams.forEach(t => { const r = latest.find(x => norm(x.team) === norm(t.name)); t.last = r ? r.placement : 0; });
  await save(KEYS.roster, cleanRoster({ teams: roster }));
  await save(KEYS.standings, cleanStandings({ teams }));
  await save(KEYS.matches, matches);

  const first = results.find(r => r.placement === 1);
  if (first) {
    await save(KEYS.winner, cleanWinner({
      tag: `MATCH ${match} WINNER`, team: find(first.team).name, finishes: first.finishes, place: placementPoints(1),
    }));
  }
  return { ok: true, match, new_teams: created, winner_updated: Boolean(first), standings: ranked(teams) };
}

async function runTool(name, input) {
  switch (name) {
    case "get_tables":
      return snapshot();
    case "add_match_results":
      return addMatchResults(input);
    case "set_standings": {
      const prev = (await load(KEYS.standings, { teams: [] })).teams;
      const data = cleanStandings({
        teams: input.teams.map(t => ({ ...t, last: (prev.find(p => norm(p.name) === norm(t.name)) || {}).last })),
      });
      await save(KEYS.standings, data);
      return { ok: true, standings: ranked(data.teams) };
    }
    case "set_roster": {
      const data = await applyRoster(cleanRoster(input));
      return { ok: true, roster: data.teams, renamed: data.renamed };
    }
    case "set_winner": {
      const data = cleanWinner(input);
      await save(KEYS.winner, data);
      return { ok: true, winner: data };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!configured()) return res.status(503).json({ error: "Storage is not connected" });
  if (!authorized(req)) return res.status(401).json({ error: "Wrong password" });

  const { history = [], text = "", images = [] } = req.body || {};
  if (!Array.isArray(history) || !Array.isArray(images)) return res.status(400).json({ error: "Invalid body" });
  if (!text.trim() && !images.length) return res.status(400).json({ error: "Send a message or an image" });

  try {
    const client = new Anthropic();
    const content = [];
    for (const [i, img] of images.entries()) {
      if (!IMAGE_TYPES.has(img.media_type)) return res.status(400).json({ error: `Unsupported image type ${img.media_type}` });
      const file = await client.files.upload({
        file: await toFile(Buffer.from(img.data, "base64"), `screenshot-${Date.now()}-${i}`, { type: img.media_type }),
      });
      content.push({ type: "image", source: { type: "file", file_id: file.id } });
    }
    if (text.trim()) content.push({ type: "text", text: text.trim() });

    const messages = [...history, { role: "user", content }];
    const changed = new Set();
    let reply = "";

    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await client.beta.messages.create({
        model: "claude-opus-5-5",
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        cache_control: { type: "ephemeral" },
        system: SYSTEM,
        tools: TOOLS,
        messages,
      });
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "refusal") {
        reply = "The AI declined this request. Try again or update the tables by hand.";
        break;
      }
      if (response.stop_reason === "pause_turn") continue;

      const calls = response.content.filter(b => b.type === "tool_use");
      if (response.stop_reason !== "tool_use" || !calls.length) {
        reply = response.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
        if (response.stop_reason === "max_tokens") reply += "\n(Reply was cut off.)";
        break;
      }

      const results = [];
      for (const call of calls) {
        try {
          const out = await runTool(call.name, call.input);
          if (call.name !== "get_tables") changed.add(call.name);
          results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(out) });
        } catch (e) {
          results.push({ type: "tool_result", tool_use_id: call.id, content: e.message, is_error: true });
        }
      }
      messages.push({ role: "user", content: results });
      if (step === MAX_STEPS - 1) reply = "Stopped after too many steps. Check the tables.";
    }

    const tables = await snapshot();
    return res.status(200).json({ reply, history: messages, changed: [...changed], ...tables });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return res.status(500).json({ error: "ANTHROPIC_API_KEY is missing or invalid" });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "AI is rate limited, try again in a moment" });
    if (e instanceof Anthropic.APIError) return res.status(502).json({ error: `AI error ${e.status}: ${e.message}` });
    return res.status(500).json({ error: e.message });
  }
}
