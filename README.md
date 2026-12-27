# ranyet

**Your code changed. Has it run yet?** See which lines of your git diff actually ran before you commit them.

[![Tests](https://img.shields.io/github/actions/workflow/status/CHAITANYA-2002/ranyet/test.yml?branch=main&style=flat-square&label=tests)](https://github.com/CHAITANYA-2002/ranyet/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/ranyet?style=flat-square&logo=npm&logoColor=white&color=CB3837)](https://www.npmjs.com/package/ranyet)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=flat-square&logo=javascript&logoColor=black)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square&logo=python&logoColor=white)
![Vue](https://img.shields.io/badge/Vue-4FC08D?style=flat-square&logo=vuedotjs&logoColor=white)
![Svelte](https://img.shields.io/badge/Svelte-FF3E00?style=flat-square&logo=svelte&logoColor=white)
![Node 20+](https://img.shields.io/badge/Node-20%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![MIT](https://img.shields.io/badge/licence-MIT-FFE49A?style=flat-square)

![A bakery checkout on the left. On the right, changed lines light up as the coupon and payment buttons are clicked. The payment retry code stays dark.](docs/media/ranyet.gif)

You changed 46 lines, or an AI did. You clicked around, it worked, you are about to commit.
The checkout above says "Order placed", but the retry code has never run once. ranyet shows you that.

```
npx ranyet npm run dev
```

Put `ranyet` in front of the command you already use. Click around in your app, and changed lines light up as they run. Lines that never ran stay dark.

- **It is not test coverage.** It follows what you do by hand, and needs no tests. It works with test runs too.
- **It works in the terminal alone.** No browser needed for scripts, APIs and tests.
- **It is free and stays on your computer.** No config, no account, no AI key, no telemetry. MIT licence.

For every day: `npm install -g ranyet`. For a team: `npm install -D ranyet`.

## It never guesses

Coverage tools based on V8 count blocks. If `JSON.parse` throws, they still report the lines after it as covered:

```js
const data = JSON.parse(input)   // throws
save(data)                       // V8 coverage: ran.  ranyet: never ran.
```

When ranyet cannot be sure, it says "cannot tell" and gives the reason. [How that is checked](#can-i-trust-it)

## What to type

| You have | Type |
|---|---|
| A web app or server | `npx ranyet npm run dev` |
| A script | `npx ranyet solution.py` or `npx ranyet app.ts` |
| A plain web page | `npx ranyet index.html` |
| Tests | `npx ranyet npm test`, `npx ranyet pytest` |
| No idea | `npx ranyet` alone. It looks at your folder and offers a command. |

```
$ npx ranyet solution.py 55
pass

ranyet: 1 of 4 lines never ran, 1 ran only in part.

  solution.py:5
      4 |     if marks < 0:
    > 5 |         raise ValueError("marks cannot be negative")

Ran only in part
  solution.py:7  return "A" if marks >= 80 else "pass" if marks >= 40 else "fail"
      this part never ran: "A"
      this part never ran: "fail"
```

- **Click in the window that ranyet opens.** Your normal browser is not followed. The new window has a profile of its own, so you sign in to your app there once.
- **No git repository yet?** It still works. Then every line counts as new.
- **Everything already committed?** Add `--base HEAD~1`, or `--base main` on a branch.

## What the colours mean

| Line | Meaning |
|---|---|
| Lit | It ran. A line shines for a moment when it runs, and then goes on as a calm lamp. |
| Half lit | Part of it ran. The part that never did is marked. |
| Dark, with a red edge | It never ran. |
| Dotted edge | ranyet cannot tell, and says why. |
| Plain | It cannot run: types, imports, comments, braces, markup. |

Lit means the line **ran**. It does not mean the line is correct.

What ran is remembered when you stop and start again, for as long as that code stays the same. Edit a line, and only that line goes dark. `--fresh` starts over.

## The live page

Keep it open on a second screen. The bar on top names what your last click ran, and errors with their line.

| Key | |
|---|---|
| `N` `P` | next and previous place that is left |
| `E` | open that place in your editor |
| `L` | show only what is left. The page gets shorter as you click through your app |
| `C` | clear the lights, then click one thing and see exactly what it runs, for the first time or again |
| `F` | follow: scroll to what just ran |
| `Y` | copy what never ran, for a pull request or a coding agent |

Clicking a line number opens it in VS Code, Cursor, Windsurf, VSCodium or Zed. For another editor set `RANYET_EDITOR`, for example `webstorm --line {line} {file}`.

## Before you commit

`ranyet status` tells what has run so far, without running anything, also while your server is still running. With `--check` it ends with exit code 3 when a changed line never ran. As a git hook in `.git/hooks/pre-commit`:

```sh
#!/bin/sh
npx ranyet status --staged --check
```

You try your change as always, and the hook only asks when something was never tried. To commit anyway: `git commit --no-verify`.

## On pull requests

In GitHub Actions, ranyet compares with the target of the pull request by itself. It marks the lines that never ran in the "Files changed" view and writes a summary. No token, no bot:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
- run: npm ci
- run: npx ranyet npm test          # add --check to make it a required test
```

`--lcov lcov.info` writes a file for Codecov and for editor extensions such as Coverage Gutters. `--md result.md` writes Markdown.

## For coding agents

Agents say "done" about code that never ran. Put this into your `AGENTS.md` or `CLAUDE.md`:

```
Before you say that a change is done, run: npx ranyet --check <the command that uses it>
Exit code 3 means that changed lines never ran. The output lists them. Run them, or explain why they cannot run.
For a server, start it with ranyet in the background, send requests, then ask: npx ranyet status --json -
Never claim that a line listed under "Cannot tell" works.
```

The JSON begins with a one-line `summary` and the lists `never`, `partial` and `unsure`, each with file, line, code and reason. With `--json result.json` the file is written again and again while the command runs.

## What it follows

| | |
|---|---|
| Browser | Vite, Next.js (webpack and Turbopack), webpack with source maps, plain JavaScript files, scripts inside HTML pages, workers. Uses the Chrome, Edge or Brave you already have. |
| Vue and Svelte | The scripts of components, through Vite. Templates are not followed, so their lines stay plain. |
| Node 18+ | JavaScript, and TypeScript through tsx, tsc or esbuild with source maps, Vite, Vitest, Next.js or Node itself. Child processes and worker threads too. ranyet itself needs Node 20. |
| Python 3.8+ | Scripts, servers and tests. Best on 3.12 and newer, where it is faster and also works next to coverage. Which side of a condition on one line ran needs 3.11. |

Works on Windows, Linux and macOS: the tests run on all three with every change. That Mac has an Intel processor, so if you have one with an Apple chip, [tell us how it went](https://github.com/CHAITANYA-2002/ranyet/issues/15).

Not followed yet: templates of Vue and Svelte, `onclick="..."` in HTML, Bun, Deno, Firefox and Safari, browsers that Playwright or Cypress start. For Docker, put ranyet inside the container: `docker compose run app npx ranyet npm test`.

Some things ranyet leaves alone on purpose, and says so with "cannot tell":

- Minified builds, and builds that change your code without a source map.
- Runs that measure V8 coverage, such as `c8` or `vitest --coverage`. Markers would change their numbers.
- Scripts whose bytes the page checks with a hash.
- Client components in Next.js with Turbopack right after a hot update. Reload the page, and they are followed again.

## Can I trust it?

A tool like this is useless if it lies, so it is built around that.

ranyet plants a tiny marker before each changed statement and in each side of a condition, only in the copy that runs in memory. For Python it asks the interpreter itself. **Your files are never touched.** Even `String(myFunction)` and error messages show your code as you wrote it. Three rules keep it honest:

1. A marker counts for a line only when its place, its kind and the conditions around it all match your source.
2. Silence is not proof. Every prepared script first gives a sign of life. Without it, or when code ran where ranyet could not look, the answer is "cannot tell", never "never ran".
3. If anything about the planted code looks off, your original code runs instead.

We check it against an independent count. Real libraries (acorn, commander, diff, mustache, router, semver, yaml, ranyet itself, and 12 modules of Python) run once with their own counters and no ranyet, then again under ranyet. Every statement and every side of every condition is compared:

| Runs through | Lines that agree | Wrong | "Cannot tell" |
|---|---|---|---|
| Node | 13,402 | 0 | 4 |
| tsx | 14,761 | 0 | 4 |
| esbuild | 14,761 | 0 | 4 |
| tsc | 1,359 | 0 | 0 |
| Vite (server) | 10,568 | 0 | 8 |
| Vitest | 10,572 | 0 | 4 |
| webpack, four kinds of source map | 53,484 | 0 | 140 |
| Python 3.11, 3.12, 3.13 and 3.14 | 21,079 | 0 | 9 |

Run it yourself with `npm run truth` and `python scripts/truth/python.py`. If you find a wrong line, please open an issue: that is the most important kind of bug here.

## Does it slow my app down?

A script starts about half a second later. The first page of a web app takes one to three seconds longer. After that you will hardly notice. A small Next.js 16 app on a Windows laptop, median of three runs:

| | Without | With ranyet |
|---|---|---|
| First page, Turbopack | 3.6 s | 4.8 s |
| First page, webpack | 7.8 s | 10.3 s |
| Later pages, Turbopack | 34 ms | 38 ms |
| Later pages, webpack | 35 ms | 38 ms |

Only changed files are touched. A changed line costs up to about ten nanoseconds each time it runs. You notice that only in loops with many million rounds: 100 million times `x += i` took 1.1 seconds instead of 0.1. Every `JSON.parse` that fails in Node costs a fraction of a millisecond more, which matters only when thousands of them fail. WebAssembly in Node is slowed down as well, by two to three times, also when it did not change ([issue 6](https://github.com/CHAITANYA-2002/ranyet/issues/6)).

## Options

```
ranyet [options] <your command>
ranyet [options] status

--base <ref>     compare with a branch or commit instead of the last commit
--staged         only what you are about to commit
--fresh          forget what ran in earlier runs

--check          end with exit code 3 when a changed line never ran
--strict         like --check, also for lines that ran only in part or could not be followed
--json <file>    the result as JSON, "-" for standard output
--md <file>      the result as Markdown, for a pull request
--lcov <file>    for Codecov and editor extensions such as Coverage Gutters
--html <file>    where to save the report page
--open           open the report page at the end

--url <address>  address of your app, if ranyet does not find it by itself
--no-browser     do not open a browser, only follow Node and Python
--port <number>  port of the live page. An open tab then goes on after a restart
```

Options go before your command. For test commands, such as `npm test`, no browser is opened unless you pass `--url`. Set `RANYET_BROWSER` to the path of another Chromium browser.

## How is this different from...

- **Coverage tools (c8, Istanbul, coverage.py, diff-cover):** they answer "what do my tests reach?" and need tests. ranyet answers "what have I tried?" and needs none.
- **The Coverage panel in Chrome:** it shows whole bundles, not your diff, and nothing from your server.
- **Console Ninja, Wallaby and Quokka:** they show values and test results inside the editor. ranyet shows the part of your change that nothing has touched, in the browser and on the server together.
- **AI code review:** it gives an opinion about the code. ranyet reports what happened.

## Privacy

ranyet has no telemetry and contacts no server of its own. To find your app it asks each local port that your command opens once for its front page. The live page listens only on `127.0.0.1` behind a random key. Files that ranyet does not follow, such as `.env`, are listed by name only and never read. Reports, remembered runs and the separate browser profile are kept in `~/.ranyet` and hold the code you changed. Remembered runs go away after a month without use. You can delete that folder whenever ranyet is not running.

## Contributing

```
npm install
npm test          # unit, Node, Python and real browser tests
npm run truth     # accuracy check against real libraries
```

[CONTRIBUTING.md](CONTRIBUTING.md) shows where things are. Good first contributions: a statement style that shows "cannot tell", or a framework that is not in the table above.

## Licence

MIT
