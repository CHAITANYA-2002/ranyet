import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Repo } from '../../test/harness.ts'
import { nm, type Library } from './libraries.ts'

/** Prepares the repository and returns the arguments for node, or null when the tool does not fit the library. */
export type Tool = (repo: Repo, lib: Library) => string[] | null

export const TSX = pathToFileURL(nm('tsx/dist/loader.mjs')).href

const runInRepo = (repo: Repo, code: string): void => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: repo.root, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`build failed\n${r.stderr.slice(0, 1500)}${r.stdout.slice(0, 1500)}`)
}

const esbuild = (options: object): Tool => (repo, lib) => {
  const all = {
    entryPoints: [lib.main], bundle: true, treeShaking: false, platform: 'node', format: 'cjs', outfile: 'dist/out.cjs', logLevel: 'error',
    external: ['@babel/*', '@jridgewell/*', 'node:*'], define: { 'import.meta.url': '__filename' }, ...options,
  }
  runInRepo(repo, `import { build } from 'esbuild'; await build(${JSON.stringify(all)})`)
  return ['dist/out.cjs']
}

const webpack = (devtool: string): Tool => (repo, lib) => {
  if (lib.main.endsWith('.ts')) return null
  runInRepo(repo, `import webpack from 'webpack'
webpack({ mode: 'development', target: 'node', entry: './${lib.main}', devtool: '${devtool}', output: { filename: 'out.js', path: process.cwd() + '/dist' } },
  (error, stats) => { if (error || stats.hasErrors()) { console.error(error ?? stats.toString()); process.exit(1) } })`)
  return ['dist/out.js']
}

export const TOOLS: Readonly<Record<string, Tool>> = {
  node: (_repo, lib) => (lib.main.endsWith('.ts') ? null : [lib.main]),
  tsx: (_repo, lib) => ['--import', TSX, lib.main],
  esbuild: esbuild({ sourcemap: true }),
  'esbuild-min': esbuild({ sourcemap: 'inline', minify: true }),
  tsc: (repo, lib) => {
    if (!lib.main.endsWith('.ts')) return null
    repo.write({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', rewriteRelativeImportExtensions: true, sourceMap: true, outDir: 'dist', rootDir: '.',
          skipLibCheck: true, noCheck: true, types: [],
        },
        include: ['main.ts', 'src'],
      }),
    })
    const r = spawnSync(process.execPath, [nm('typescript/bin/tsc'), '-p', '.'], { cwd: repo.root, encoding: 'utf8' })
    if (!fs.existsSync(path.join(repo.root, 'dist/main.js'))) throw new Error(`tsc failed\n${r.stdout.slice(0, 800)}`)
    return ['dist/main.js']
  },
  'webpack-eval-map': webpack('eval-source-map'),
  'webpack-map': webpack('source-map'),
  'webpack-cheap': webpack('cheap-module-source-map'),
  'webpack-eval-cheap': webpack('eval-cheap-module-source-map'),
  'webpack-eval': webpack('eval'),
  vite: (repo, lib) => {
    if (lib.commonjs) return null
    repo.write({
      'run.mjs': `import { createServer } from 'vite'
const s = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, hmr: false, watch: null }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true } })
await s.ssrLoadModule('/${lib.main}'); await s.close()`,
    })
    return ['run.mjs']
  },
  vitest: (repo, lib) => {
    if (lib.commonjs) return null
    repo.write({ 'x.test.js': `import { test } from 'vitest'\ntest('x', async () => { await import('./${lib.main}') }, 60_000)\n` })
    return [nm('vitest/vitest.mjs'), 'run', '--root', '.']
  },
}
