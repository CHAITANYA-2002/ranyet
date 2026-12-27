import fs from 'node:fs'
import path from 'node:path'
import { DIST } from '../paths.ts'
import type { Report } from '../engine/report.ts'

/** Arguments of a command can hold passwords, so a saved report stops at the first option. */
export const publicCommand = (command: string): string => { const words = command.split(' '); const at = words.findIndex((w, i) => i > 0 && /^-|=/.test(w)); return words.slice(0, at < 0 ? 4 : Math.min(at, 4)).join(' ') }

/** One self-contained page. With a token it is the live view, with a report it is a saved snapshot. */
export function pageHtml({ token = '', isLasting = false, report }: { token?: string; /** The address stays the same the next time. */ isLasting?: boolean; report?: Report }): string {
  const css = fs.readFileSync(path.join(DIST, 'page.css'), 'utf8')
  const js = fs.readFileSync(path.join(DIST, 'page.js'), 'utf8').replace(/<\/script/gi, '<\\/script')
  const data = report ? JSON.stringify({ ...report, root: '', command: publicCommand(report.command) }).replace(/</g, '\\u003c') : 'null'
  return `<!doctype html>
<html lang="en" data-token="${token}"${isLasting ? ' data-lasting' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>ranyet</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%23243063'/%3E%3Cpath d='M3 3h4v4H3zM9 9h4v4H9z' fill='%23ffe49a'/%3E%3Cpath d='M9 3h4v4H9zM3 9h4v4H3z' fill='%23111734'/%3E%3C/svg%3E">
<style>${css}</style>
</head>
<body>
<div class="sky" id="sky">
  <h1 class="verdict" id="verdict" aria-live="polite">Starting</h1>
  <p class="about" id="about"></p>
  <ul class="legend" aria-label="What the colours mean">
    <li><i class="ran"></i>It ran</li><li><i class="partial"></i>Only a part of it ran</li><li><i class="never"></i>It never ran</li><li><i class="unsure"></i>ranyet cannot tell</li><li><i class="plain"></i>Not changed, or it cannot run</li>
  </ul>
  <ul class="street" id="street" aria-label="Changed files"></ul>
</div>
<div class="bar" id="bar">
  <div class="steps">
    <button type="button" id="prev" title="Previous place that is left (P)" aria-label="Previous place that is left"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 10.5 8 5.5l5 5"/></svg></button>
    <span id="position"></span>
    <button type="button" id="next" title="Next place that is left (N)" aria-label="Next place that is left"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 5.5 5 5 5-5"/></svg></button>
  </div>
  <label title="Hide everything that ran (L)"><input type="checkbox" id="short"> Only what is left</label>
  <label class="live" title="Scroll to what just ran (F)"><input type="checkbox" id="follow"> Follow</label>
  <button type="button" class="live" id="mark" title="Then click one thing in your app, and see exactly what it runs (C)">Clear the lights</button>
  <button type="button" id="copy" title="Copy what never ran, for a pull request or a coding agent (Y)">Copy</button>
  <button type="button" id="help" title="Keys (?)" aria-label="Keys">?</button>
  <p class="news live" id="news" role="status"></p>
</div>
<main>
  <div class="empty" id="empty" hidden><strong>Nothing to show yet.</strong> Edit a file and its lines appear here. To look at work you already committed, start ranyet with <code>--base HEAD~1</code>, or with the name of a branch.</div>
  <div class="empty" id="done" hidden><strong>Nothing is left.</strong> Every changed line that can run has run.</div>
  <div id="files"></div>
  <details class="others" id="others" hidden><summary id="others-title"></summary><p>ranyet follows JavaScript, TypeScript and Python, also inside HTML pages, Vue and Svelte files.</p><ul id="others-list"></ul></details>
</main>
<dialog class="keys" id="keys">
  <h2>Keys</h2>
  <dl>
    <dt><kbd>N</kbd> <kbd>P</kbd></dt><dd>Next and previous place that is left</dd>
    <dt class="live"><kbd>E</kbd></dt><dd class="live">Open that place in your editor</dd>
    <dt><kbd>L</kbd></dt><dd>Show only what is left</dd>
    <dt class="live"><kbd>C</kbd></dt><dd class="live">Clear the lights, to see what your next click runs</dd>
    <dt class="live"><kbd>F</kbd></dt><dd class="live">Follow: scroll to what just ran</dd>
    <dt><kbd>Y</kbd></dt><dd>Copy the lines that never ran</dd>
  </dl>
  <form method="dialog"><button>Close</button></form>
</dialog>
<div class="toast" id="toast" role="status"></div>
<script type="application/json" id="report">${data}</script>
<script>${js}</script>
</body>
</html>`
}
