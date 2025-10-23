#!/usr/bin/env node
import { build } from 'esbuild';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

async function main() {
  const entry = join(__dirname, '..', 'src', 'server.js');
  const outdir = join(__dirname, '..', 'dist');
  await build({
    entryPoints: [entry],
    outdir,
    bundle: true,
    platform: 'node',
    target: ['node18'],
    format: 'esm',
    sourcemap: true,
  });
  console.log('Built to', outdir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

