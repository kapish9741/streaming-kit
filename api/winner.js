import { KEYS, cleanWinner, tableHandler } from "./_store.js";

export default tableHandler(KEYS.winner, cleanWinner, null);
