// Starts the API and the web app together, like most full stack projects do.
import { spawn } from 'node:child_process'

const run = (args) => spawn(process.execPath, args, { stdio: 'inherit' })
run(['node_modules/tsx/dist/cli.mjs', 'server/index.ts'])
run(['node_modules/vite/bin/vite.js', '--port', process.env.PORT ?? '5320', '--strictPort', '--clearScreen', 'false'])
