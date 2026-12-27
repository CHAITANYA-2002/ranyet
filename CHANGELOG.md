# Changes

## 0.2.0

**New**

- Scripts in Vue and Svelte components and inside HTML pages are followed.
- Python 3.11 and newer: which side of `x if c else y`, `and`, `or`, a comprehension or a one-line `if` ran.
- What ran is remembered between runs, until the code changes. `--fresh` starts over.
- `ranyet status` tells what has run so far without running anything.
- `--check` and `--strict` for commit hooks and coding agents, `--staged` for what you are about to commit.
- Notes on the lines of a pull request in GitHub Actions, without any setup.
- `ranyet solution.py`, `ranyet app.ts` and `ranyet index.html` work without naming a program or a server. `ranyet` alone offers a command and starts it.
- `--md`, `--lcov`, `--open`, and `--json -` for standard output. The JSON begins with short lists of what is left, and is written while the command still runs.
- The live page: keys to walk through what is left, a view that hides what is done, what your last click ran, lines that ran for the first time apart from those that ran again, and an address that survives a restart with `--port`.

**Better**

- A line that ran only in part names the part that never ran. No headline says that everything ran while something is left.
- The terminal shows the condition above a line that never ran.
- After a typing mistake ranyet names the file, script or program you probably meant.
- When a Node program ends with an error, the message shows your code as you wrote it.
- A short script starts a third faster, and changed loops run several times faster than under 0.1.0.
- With one commit and no changes, every line counts.
- Python code that keeps calling `eval` or `exec` no longer needs more and more memory, and very large Python files are followed much faster.
- Two runs that end at the same moment both keep their results. Results of folders that nobody used for a month are dropped.
- Files in a git submodule, and Python files on a computer without Python, are named with the reason.
- Three quick Ctrl+C stop a command that ignores the first one, on every system.

**Fixed**

- A linked package that Vite bundles ahead of time was shown as never loaded.
- After `mock-fs` without `mock.restore()`, lines that ran were shown as never ran.
- Python: when a signal handler of the program raised an error, for example a timeout, while ranyet was writing, lines that ran afterwards could be shown as never ran, and the program became slow. With Python 3.12 and newer the error could also get lost, so that the timeout never came.
- Python errors that the program catches are no longer shown as crashes.
- Files that no test imports are "never loaded" with Vitest 5, not "cannot tell".
- A page without a `<!doctype html>`, such as a first Express or Flask page, opens in seconds.
- An API without a front page no longer opens an empty browser window.
- On a Mac, the browser no longer waits for access to the keychain.
- `ranyet app.ts` uses `npx tsx` where Node cannot read types by itself.
- On a busy computer, a page with `integrity` hashes could refuse a script until it was loaded again. ranyet now connects to a window before the page loads in it.
- "Clear the lights" is done only when the running programs have heard of it. Before, what ran in the first fifth of a second after it stayed dark.
- The browser window of a project takes about 12 MB on the disk. Before, the browser fetched more than 100 MB for each project.
- A script that is still on its way into the page when the command ends is "cannot tell", not "never loaded".

## 0.1.0

The first version.
