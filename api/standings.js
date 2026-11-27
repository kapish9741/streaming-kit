import { KEYS, cleanStandings, tableHandler } from "./_store.js";

export default tableHandler(KEYS.standings, cleanStandings, { teams: [] });
