// SPDX-License-Identifier: GPL-3.0-only
import { build } from 'esbuild';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ['src/adapter.js'],
  outfile: 'index.js',
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  target: 'es2020',
  minify: true,
  legalComments: 'eof',
  banner: { js: '/* MeiloX KuGou Concept source. See LICENSE and NOTICE. */' }
});
if ((await stat(new URL('index.js', import.meta.url))).size > 256 * 1024) {
  throw new Error('The source entry exceeds the MeiloX limit');
}
