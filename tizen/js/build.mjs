// Bundles a React Native entry for the TV runtime (Jint, in tizen/Miauwatch.Native):
//   node tizen/js/build.mjs <entry.tsx> <out.js> [--minify]
//
// 'react-native' resolves to packages/react-native-tizen, and the frontend's path aliases
// (@shared, @features, @pages) work. Entries can map more modules with a `tizen.aliases.json`
// beside them ({ "module": "./replacement.ts" }).
//
// Jint 3 can't suspend on a promise only .NET settles: its `await` spins until the promise settles,
// and its generators don't suspend inside try blocks. So the bundle goes through TypeScript's ES5
// output, where async functions are a plain state machine (__awaiter/__generator) with neither.
import { build, transform } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');

export async function bundle(entry, outfile, { minify = false, quiet = false } = {}) {
  const entryDir = path.dirname(path.resolve(entry));
  const aliasFile = path.join(entryDir, 'tizen.aliases.json');
  const entryAliases = fs.existsSync(aliasFile) ? JSON.parse(fs.readFileSync(aliasFile, 'utf8')) : {};
  const replacements = Object.fromEntries(Object.entries(entryAliases).map(([module, file]) => [module, path.resolve(entryDir, file)]));

  const result = await build({
    entryPoints: [path.resolve(entry)],
    bundle: true,
    format: 'iife',
    target: 'es2017',
    outfile,
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': minify ? '"production"' : '"development"', __TIZEN_BUILD__: 'true' },
    nodePaths: [path.join(repo, 'node_modules'), path.join(repo, 'frontend/node_modules')],
    alias: {
      'react-native': path.join(repo, 'packages/react-native-tizen/src/index.ts'),
      '@shared': path.join(repo, 'frontend/src/shared'),
      '@pages': path.join(repo, 'frontend/src/pages'),
      '@features': path.join(repo, 'frontend/src/features'),
      '@miauwatch/backend': path.join(repo, 'backend/src/client.ts'),
    },
    plugins: [
      {
        name: 'entry-aliases',
        setup(b) {
          const names = Object.keys(replacements);
          if (!names.length) return;
          const pattern = new RegExp(`^(${names.map(n => n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`);
          b.onResolve({ filter: pattern }, args => ({ path: replacements[args.path] }));
        },
      },
    ],
    metafile: true,
    logLevel: 'warning',
  });

  const bundled = result.outputFiles[0].text;
  const es5 = ts.transpileModule(bundled, {
    compilerOptions: { target: ts.ScriptTarget.ES5, downlevelIteration: true, allowJs: true, removeComments: true },
  }).outputText;
  // Jint parses all of it at start-up; smaller source parses faster.
  const code = minify ? (await transform(es5, { minify: true, target: 'es5' })).code : es5;
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  fs.writeFileSync(outfile, code);

  if (!quiet) {
    const inputs = Object.entries(result.metafile.inputs)
      .map(([file, info]) => [file.replace(repo + '/', ''), info.bytes])
      .sort((a, b) => b[1] - a[1]);
    console.log(`${path.relative(repo, outfile)}: ${code.length} bytes (bundle ${bundled.length}). Largest inputs:`);
    for (const [file, bytes] of inputs.slice(0, 6)) console.log(String(bytes).padStart(8), file);
  }
  return code.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [entry, out] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  if (!entry || !out) {
    console.error('usage: node tizen/js/build.mjs <entry.tsx> <out.js> [--minify]');
    process.exit(1);
  }
  await bundle(entry, path.resolve(out), { minify: process.argv.includes('--minify') });
}
