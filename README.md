# ranyet

**Your code changed. Has it run yet?** See which lines of your git diff actually ran before you commit them.

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=flat-square&logo=javascript&logoColor=black)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square&logo=python&logoColor=white)
![Node 20+](https://img.shields.io/badge/Node-20%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![MIT](https://img.shields.io/badge/licence-MIT-FFE49A?style=flat-square)

![A bakery checkout on the left. On the right, changed lines light up as the coupon and payment buttons are clicked. The payment retry code stays dark.](docs/media/ranyet.gif)

You changed 46 lines, or an AI did. You clicked around, it worked, you are about to commit.
The checkout above says "Order placed", but the retry code has never run once. ranyet shows you that.

```
npx ranyet npm run dev
```

Put `ranyet` in front of the command you already use. Your app opens in one window and your diff in another. Click around, and changed lines light up as they run. Lines that never ran stay dark.

Nothing to install first, no config, no tests to write, no account, no AI key. Everything stays on your computer.

- **Click in the window that ranyet opens.** Your normal browser is not followed.
- **No git repository yet?** It still works. Then every line counts as new.
- **Everything already committed?** Add `--base HEAD~1`, or `--base main` on a branch.
- **Not sure what to type?** Run `npx ranyet` alone, and it suggests a command for your folder.

## It also works without a browser

```
$ npx ranyet python solution.py

ranyet: 2 of 8 changed lines never ran.

  solution.py:3
              raise ValueError("marks cannot be negative")

  solution.py:7
              return "B"
```

Any command works: `node script.js`, `npm test`, `pytest`, `uvicorn app:app --reload`.

## What the colours mean

| Line | Meaning |
|---|---|
| Lit | It ran. |
| Half lit | Part of it ran. One side of a condition on it never did, for example. |
| Dark, with a red edge | It never ran. |
| Dotted edge | ranyet cannot tell, and says why instead of guessing. |
| Plain | It cannot run: types, imports, comments, braces. |

Lit means the line **ran**. It does not mean the line is correct.

## Handy things

- **Clear the lights**, then click one button in your app. You see exactly the code behind that button.
- **Copy lines that never ran** and paste them into a pull request, or give them to your coding agent.
- Click a line number to open that line in your editor.
- An uncaught error is shown on the line that threw it.
- Edit a line and only that line goes dark again. Results survive reloads and hot reload.
- `--base main` looks at your whole branch instead of uncommitted work.
- `--json result.json` writes the result for scripts and coding agents.

## What it follows

| | |
|---|---|
| Browser | Vite, Next.js (webpack and Turbopack), webpack with source maps, plain JavaScript files, workers. Uses the Chrome, Edge or Brave you already have, with a separate profile. |
| Node 18+ | JavaScript, and TypeScript through tsx, tsc or esbuild with source maps, Vite, Vitest, Next.js or Node itself. Child processes and worker threads too. ranyet itself needs Node 20. |
| Python 3.8+ | Scripts, servers and tests. Best on 3.12+, where it is faster and also works next to coverage. |

Not followed yet: Vue and Svelte files, scripts inside HTML files, Bun, Deno, Firefox and Safari.

Some things ranyet leaves alone on purpose, and says so with "cannot tell":

- Minified builds, and builds that change your code without a source map.
- Runs that measure V8 coverage, such as `c8` or `vitest --coverage`. Markers would change their numbers.
- Scripts whose bytes the page checks with an `integrity` hash.
- Client components in Next.js with Turbopack right after a hot update. Reload the page, and they are followed again.

It has been tested on Windows and Linux. Nobody has tried it on a Mac yet. If you do, please tell us how it went.

## Can I trust it?

A tool like this is useless if it lies, so it is built around that.

Coverage tools based on V8 count blocks. If `JSON.parse` throws, they still report the lines after it as covered:

```js
const data = JSON.parse(input)   // throws
save(data)                       // V8 coverage: ran.  ranyet: never ran.
```

ranyet plants a tiny marker before each changed statement and in each side of a condition, only in the copy that runs in memory. **Your files are never touched.** Even `String(myFunction)` shows your code as you wrote it. Three rules keep it honest:

1. A marker counts for a line only when its place, its kind and the conditions around it all match your source.
2. Silence is not proof. Every prepared script first gives a sign of life. Without it, or when code ran where ranyet could not look, the answer is "cannot tell", never "never ran".
3. If anything about the planted code looks off, your original code runs instead.

We check it against an independent count. Real libraries (acorn, commander, diff, mustache, router, semver, yaml and ranyet itself) run once with their own counters and no ranyet, then again under ranyet with different build tools. Every statement and every side of every condition is compared:

| Runs through | Lines that agree | Wrong | "Cannot tell" |
|---|---|---|---|
| Node | 13,402 | 0 | 4 |
| tsx | 14,476 | 0 | 4 |
| esbuild | 14,476 | 0 | 4 |
| tsc | 1,074 | 0 | 0 |
| Vite (server) | 10,283 | 0 | 8 |
| Vitest | 10,244 | 0 | 47 |
| webpack, four kinds of source map | 53,484 | 0 | 140 |

Run it yourself with `npm run truth`. If you find a wrong line, please open an issue: that is the most important kind of bug here.

## Does it slow my app down?

The first page takes one to three seconds longer. After that you will hardly notice. A small Next.js 16 app on a Windows laptop, median of three runs:

| | Without | With ranyet |
|---|---|---|
| First page, Turbopack | 3.6 s | 4.8 s |
| First page, webpack | 7.8 s | 10.3 s |
| Later pages, Turbopack | 34 ms | 38 ms |
| Later pages, webpack | 35 ms | 38 ms |

Only changed files are touched. The worst case is a changed loop that does nothing but arithmetic: it can run up to about three times slower. WebAssembly in Node is slowed down as well, by two to three times, also when it did not change ([issue 6](https://github.com/CHAITANYA-2002/ranyet/issues/6)).

## Options

```
ranyet [options] <your command>

--base <ref>     compare with a branch or commit instead of the last commit
--url <address>  address of your app, if ranyet does not find it by itself
--no-browser     do not open a browser, only follow Node and Python
--port <number>  port of the ranyet page (default: any free one)
--json <file>    also write the result as JSON
--html <file>    where to save the report page
```

Options go before your command. For test commands, such as `npm test`, no browser is opened unless you pass `--url`. Set `RANYET_BROWSER` to the path of another Chromium browser, or `RANYET_EDITOR` to another editor command.

## How is this different from...

- **Coverage tools (c8, Istanbul, coverage.py, diff-cover):** they answer "what do my tests reach?" and need tests. ranyet answers "what did I just try by hand?" and needs none.
- **The Coverage panel in Chrome:** it shows whole bundles, not your diff, and nothing from your server.
- **AI code review:** it gives an opinion about the code. ranyet reports what happened.

## Privacy

ranyet has no telemetry and contacts no server of its own. To find your app it asks each local port that your command opens once for its front page. The live page listens only on `127.0.0.1` behind a random key. Files that ranyet does not follow, such as `.env`, are listed by name only and never read. Reports hold the code you changed, so think before you share one. They are kept in `~/.ranyet` together with the separate browser profile, and you can delete that folder whenever ranyet is not running.

## Contributing

```
npm install
npm test          # unit, Node, Python and real browser tests
npm run truth     # accuracy check against real libraries
```

Good first contributions: a statement style that shows "cannot tell", Vue or Svelte support, or a framework that is not in the table above.

## Licence

MIT
