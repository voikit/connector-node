// dist/cjs is CommonJS inside an ESM package: say so, or Node reads it as ESM.
import { writeFileSync } from "node:fs";
writeFileSync(new URL("../dist/cjs/package.json", import.meta.url), JSON.stringify({ type: "commonjs" }) + "\n");
