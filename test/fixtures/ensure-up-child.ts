import { writeFileSync } from "node:fs";
import { join } from "node:path";

export { };

writeFileSync(join(process.env["DORI_HOME"] ?? ".", "ready"), String(process.pid));
await Bun.sleep(30_000);
