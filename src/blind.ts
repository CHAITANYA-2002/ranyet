/** Recognises commands that ranyet cannot follow, by their text. A guess too many only costs a "cannot tell". */

export interface Blind { readonly js?: string; readonly python?: string }

const OTHER_ENGINE = /(^|[\s"'\\/])(bunx?|deno|workerd|wrangler)(\.exe|\.cmd)?(?=["'\s]|$)/i
const JS = /(^|[\s"'\\/&|;(])(node|npm|npx|pnpm|yarn|tsx|ts-node|next|vite|nest|nodemon|electron)(\.exe|\.cmd)?(?=["'\s]|$)|\.[cm]?[jt]sx?(?=["'\s]|$)/i
const PYTHON = /(^|[\s"'\\/&|;(])(python[\d.]*|py|pytest|uv|poetry|pipenv|gunicorn|uvicorn|flask|celery|streamlit|jupyter)(\.exe)?(?=["'\s]|$)|\.py(?=["'\s]|$)/i
const SWITCHED_USER = /(^|[\s"'\\/&|;(])(sudo|su|setpriv|gosu|su-exec|runuser)(?=\s)/

export const runsJs = (line: string): boolean => JS.test(line) || OTHER_ENGINE.test(line)
export const runsPython = (line: string): boolean => PYTHON.test(line)

/** What a command line, as typed or as found in package.json, says about code that will escape. */
export function blindIn(line: string): Blind {
  const clean = /\benv\s+(-\S+\s+)*-i\b/.test(line) || SWITCHED_USER.test(line)
  // cross-env is itself a Node program, and is followed when it starts the next one.
  const options = /\bNODE_OPTIONS=/.test(line.replace(/\bcross-env(-shell)?\s+(\S+=("[^"]*"|\S*)\s+)*/g, ''))
  const js = OTHER_ENGINE.test(line) ? `${OTHER_ENGINE.exec(line)![2]} does not run its code in Node` : clean || options ? 'part of the command runs with its own environment' : undefined
  const isolated = PYTHON.test(line) && /\s-[a-zA-Z]*[IES][a-zA-Z]*(\s|$)/.test(line)
  const python = isolated ? 'Python was told to ignore the environment' : clean || /\bPYTHONPATH=/.test(line) ? 'part of the command runs with its own environment' : undefined
  return { ...(js && runsJs(line) ? { js } : {}), ...(python && runsPython(line) ? { python } : {}) }
}
