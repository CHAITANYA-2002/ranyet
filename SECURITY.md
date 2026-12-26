# Security

ranyet runs on your computer, reads your source code and drives a browser, so problems here matter.

Please do not put the details of a security problem into a public issue. Open an issue that only says you found one, and you will get a private way to send the rest.

Fixes are made for the newest version on npm.

What ranyet promises:

- It sends nothing to anybody. There is no telemetry.
- The live page listens only on `127.0.0.1` and needs the random key in its address.
- It never writes to the files of your project. With `--json`, `--html` and similar options it writes the file you name.
- Files that it does not follow, such as `.env`, are listed by name and never read.
