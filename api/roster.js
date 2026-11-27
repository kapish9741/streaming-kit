import { KEYS, cleanRoster, seedStandings, tableHandler } from "./_store.js";

// Saving the roster also adds any new team to the standings with 0 points.
export default tableHandler(KEYS.roster, cleanRoster, { teams: [] }, seedStandings);
