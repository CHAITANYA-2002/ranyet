import fs from 'node:fs'
import path from 'node:path'

/** The command that people most likely want in this folder, or null. */
export function suggestCommand(cwd: string): string | null {
  const has = (name: string) => fs.existsSync(path.join(cwd, name))
  let scripts: Record<string, unknown> = {}
  try { scripts = (JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {} } catch { /* not a Node project */ }
  const script = ['dev', 'start', 'serve', 'test'].find((name) => typeof scripts[name] === 'string')
  if (script) return `ranyet ${has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm run'} ${script}`
  if (has('manage.py')) return 'ranyet python manage.py runserver'
  const file = ['main.py', 'app.py', 'index.js', 'main.js', 'server.js'].find(has) ?? onlyOne(cwd)
  return file ? `ranyet ${file.endsWith('.py') ? 'python' : 'node'} ${/\s/.test(file) ? `"${file}"` : file}` : null
}

function onlyOne(cwd: string): string | undefined {
  try {
    const files = fs.readdirSync(cwd).filter((f) => /\.(py|[cm]?js)$/.test(f) && !/config|^\./.test(f))
    return files.length === 1 ? files[0] : undefined
  } catch { return undefined }
}
