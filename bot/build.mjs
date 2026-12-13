// Bundles the bot into one file you can copy to Termux: bot/dist/deepflow-bot.mjs
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
await build({
  entryPoints: [new URL('./src/main.ts', import.meta.url).pathname],
  outfile: new URL('./dist/deepflow-bot.mjs', import.meta.url).pathname,
  bundle: true, platform: 'node', format: 'esm', target: 'node22',
  banner: { js: `#!/usr/bin/env node\n// DeepFlow Bot — bundled from DeepFlow Pro ${version}` },
  logLevel: 'info'
});
