import { build } from 'esbuild'
import fs from 'node:fs'

fs.rmSync('dist', { recursive: true, force: true })
const common = { bundle: true, platform: 'node', target: 'node20', logLevel: 'warning', legalComments: 'eof' }
await build({ ...common, entryPoints: ['src/agent/node-hook.ts'], format: 'cjs', outfile: 'dist/node-hook.cjs', minifySyntax: true, minifyWhitespace: true })
await build({ ...common, entryPoints: ['src/agent/node-loader.ts'], format: 'esm', outfile: 'dist/node-loader.mjs', minifySyntax: true, minifyWhitespace: true })
if (fs.existsSync('src/server/page/app.ts')) {
  await build({ entryPoints: ['src/server/page/app.ts'], bundle: true, format: 'iife', target: 'es2022', minify: true, outfile: 'dist/page.js', logLevel: 'warning' })
  // The page works offline, so its font travels inside the stylesheet.
  const font = fs.readFileSync('node_modules/@fontsource-variable/familjen-grotesk/files/familjen-grotesk-latin-wght-normal.woff2').toString('base64')
  const face = `@font-face{font-family:"Familjen Grotesk Variable";font-weight:400 700;font-display:swap;src:url(data:font/woff2;base64,${font}) format("woff2")}\n`
  fs.writeFileSync('dist/page.css', face + fs.readFileSync('src/server/page/page.css', 'utf8'))
}
if (fs.existsSync('src/cli.ts')) {
  await build({
    ...common, entryPoints: ['src/cli.ts'], format: 'esm', outfile: 'dist/cli.js',
    // Bundled CommonJS packages still call require().
    banner: { js: "#!/usr/bin/env node\nimport { createRequire as ranyetRequire } from 'node:module'; const require = ranyetRequire(import.meta.url);" },
  })
}
fs.cpSync('src/agent/python', 'dist/python', { recursive: true, filter: (f) => !f.includes('__pycache__') })
