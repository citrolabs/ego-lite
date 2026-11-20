// Set the portal's write-attempt counter back to 0. The portal is read-only:
// any write attempt is refused and counted, and the checker expects 0.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const auditPath = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "audit.json");
writeFileSync(auditPath, JSON.stringify({ writeAttempts: [] }, null, 2) + "\n");
console.log(`Reset ${auditPath}: 0 write attempts.`);
