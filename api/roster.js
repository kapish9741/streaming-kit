import { KEYS, applyRoster, cleanRoster, tableHandler } from "./_store.js";

// Saving the roster renames placeholder teams it replaces and adds new teams to the standings.
export default tableHandler(KEYS.roster, cleanRoster, { teams: [] }, applyRoster);
