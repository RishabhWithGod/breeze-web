// Bundles the API into dist/index.js. Shared front end code (src/api/types.ts, calc.ts, seed data) is inlined;
// npm packages stay external and load from node_modules.
import { build } from 'esbuild';

await build({
  entryPoints: { index: 'src/index.ts', 'scripts/seedDemo': 'src/scripts/seedDemo.ts', 'scripts/aiSimulator': 'src/scripts/aiSimulator.ts', 'scripts/migrate': 'src/scripts/migrate.ts', 'scripts/seedCrew': 'src/scripts/seedCrew.ts', 'scripts/purgeDeletedAccounts': 'src/scripts/purgeDeletedAccounts.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  sourcemap: true,
  tsconfig: 'tsconfig.json',
  logLevel: 'info',
});
