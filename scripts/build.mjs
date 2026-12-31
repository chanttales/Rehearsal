import { build, context } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const opts = {
  entryPoints: ['src/ui/app.js', 'src/ui/app.css'], outdir: 'dist', bundle: true, format: 'esm', target: 'es2022',
  minify: true, legalComments: 'none', loader: { '.woff2': 'file' }, assetNames: '[name]-[hash]', logLevel: 'info',
};
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
for (const f of ['index.html', 'logo.svg']) await cp(`src/ui/${f}`, `dist/${f}`);
if (process.argv.includes('--serve')) {
  const { port } = await (await context(opts)).serve({ servedir: 'dist', port: 5173 });
  console.log(`http://localhost:${port}`);
} else await build(opts);
