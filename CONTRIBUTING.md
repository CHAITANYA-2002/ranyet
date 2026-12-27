# Contributing to ranyet

Thank you for having a look. Small fixes are as welcome as big ones.

## Start

You need Node 20 or newer, git, Python 3.8 or newer, and Chrome, Edge, Brave or Chromium for the browser tests.

```
npm install
npm test                    # everything, about three minutes
npm test -- vue             # only test files with "vue" in their name
npm run typecheck
npm run truth               # accuracy check against real libraries
node dist/cli.js npm run dev   # try your build, after npm run build
```

Two test runs at the same time get in each other's way, because they use the same ports.

## The one rule

**ranyet never guesses.** A line may only be called "never ran" when ranyet could have seen it run. In every other case the answer is "cannot tell", with the reason. A change that turns a "cannot tell" into a right answer is great. A change that turns one into a wrong answer is not, however rare the case is.

So a change to verdicts comes with a test that fails without it. `test/verdicts.test.ts` and `test/web.test.ts` show how short such a test can be: a few lines of code, and one letter per line for the answer (R ran, P partly, N never, U cannot tell, `.` cannot run).

## Where things are

| Folder | What it does |
|---|---|
| `src/cli.ts`, `src/run/` | reads the options, starts your command, finds the web page, prints the summary |
| `src/git/` | which lines changed |
| `src/analyze/` | which of them can run at all |
| `src/instrument/` | plants markers in the copy of the code that runs in memory |
| `src/agent/` | what runs inside each Node and Python process |
| `src/browser/` | does the same for scripts that the browser loads |
| `src/engine/` | turns markers that reported into a verdict for each line |
| `src/server/` | the live page |

## Pull requests

Branch from `develop` and open the pull request into `develop`. The tests run on Windows, Linux and macOS by themselves.

Good places to start: [issues for a first contribution](https://github.com/CHAITANYA-2002/ranyet/labels/good%20first%20issue).
