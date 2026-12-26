import fs from 'node:fs'
import path from 'node:path'
import { DIST } from '../paths.ts'
import type { Report } from '../engine/report.ts'

/** Arguments of a command can hold passwords, so a saved report stops at the first option. */
export const publicCommand = (command: string): string => { const words = command.split(' '); const at = words.findIndex((w, i) => i > 0 && /^-|=/.test(w)); return words.slice(0, at < 0 ? 4 : Math.min(at, 4)).join(' ') }

/** One self-contained page. With a token it is the live view, with a report it is a saved snapshot. */
export function pageHtml({ token = '', report }: { token?: string; report?: Report }): string {
  const css = fs.readFileSync(path.join(DIST, 'page.css'), 'utf8')
  const js = fs.readFileSync(path.join(DIST, 'page.js'), 'utf8').replace(/<\/script/gi, '<\\/script')
  const data = report ? JSON.stringify({ ...report, root: '', command: publicCommand(report.command) }).replace(/</g, '\\u003c') : 'null'
  return `<!doctype html>
<html lang="en" data-token="${token}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>ranyet</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%23243063'/%3E%3Cpath d='M3 3h4v4H3zM9 9h4v4H9z' fill='%23ffe49a'/%3E%3Cpath d='M9 3h4v4H9zM3 9h4v4H3z' fill='%23111734'/%3E%3C/svg%3E">
<style>${css}</style>
</head>
<body>
<div class="sky">
  <h1 class="verdict" id="verdict" aria-live="polite">Starting</h1>
  <p class="about" id="about"></p>
  <ul class="street" id="street" aria-label="Changed files"></ul>
</div>
<div class="tools">
  <button type="button" id="mark" title="Clears the lights so you can see exactly what your next click runs">Clear the lights</button>
  <button type="button" id="all" hidden>Show everything that ran</button>
  <button type="button" id="copy">Copy lines that never ran</button>
  <button type="button" id="save">Save report</button>
  <label><input type="checkbox" id="only"> Only files with dark lines</label>
</div>
<main>
  <div class="empty" id="empty" hidden><strong>Nothing to show yet.</strong> Edit a file and its lines appear here. To look at work you already committed, start ranyet with <code>--base main</code>.</div>
  <div id="files"></div>
  <details class="others" id="others" hidden><summary id="others-title"></summary><p>ranyet follows JavaScript, TypeScript and Python.</p><ul id="others-list"></ul></details>
</main>
<div class="toast" id="toast" role="status"></div>
<script type="application/json" id="report">${data}</script>
<script>${js}</script>
</body>
</html>`
}
