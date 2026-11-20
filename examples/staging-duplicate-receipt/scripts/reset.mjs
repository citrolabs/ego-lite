// Restore the seed data: two expenses (EXP-017, EXP-018), zero receipts and an
// empty submit log. Code changes are not touched; use git to restore code.
import { resetState, statePath } from "./store.mjs";

resetState();
console.log(`Reset ${statePath}: 2 expenses, 0 receipts, empty submit log.`);
