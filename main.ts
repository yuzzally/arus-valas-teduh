// Sandbox entrypoint for predicted-forex-week-01 (Node 22, standard library).
// The make.fun grader runs this offline twice and expects a byte-identical
// copy of the bind receipt: PREDICTED.json from the repository root (/bot)
// to /output/PREDICTED.json. The live forex bot is node/bot.mjs and runs on
// the entrant's own machine; nothing else here is scored.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
