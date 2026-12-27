/** `ranyet status`: what earlier runs found out about the changes as they are now. Runs nothing. */
import path from 'node:path'
import { createAnalyzer } from '../analyze/index.ts'
import { readMemory, type Memory } from '../engine/memory.ts'
import { buildReport, type Report } from '../engine/report.ts'
import { Store } from '../engine/store.ts'
import { baseOfRequest, isOnlyCommit, repoRoot, resolveBase, suggestBase } from '../git/repo.ts'
import { standInFor } from '../git/standin.ts'
import { DiffReader } from '../git/watch.ts'

export interface Status { /** What to compare with when nothing is uncommitted. */ readonly older: string | null; readonly report: Report; readonly memory: Memory; readonly root: string }

export async function readStatus(cwd: string, options: { readonly base?: string; readonly staged: boolean; /** Where the results of a repository are kept. */ readonly memoryOf: (root: string) => string }): Promise<Status> {
  const root = path.resolve(await repoRoot(cwd))
  // The same choice as for a run, so that both speak about the same lines.
  const base = options.base ?? (options.staged ? null : await baseOfRequest(root)) ?? undefined
  let commit = await resolveBase(root, base)
  const analyzer = createAnalyzer()
  const store = new Store(root, '', analyzer.analyze, analyzer.trouble)
  let files = await new DiffReader(root, commit, options.staged).read()
  const repository = !standInFor(root).GIT_DIR
  if (repository && !base && !options.staged && await isOnlyCommit(root, files.length > 0)) {
    commit = null
    files = await new DiffReader(root, commit).read()
  }
  analyzer.prepare(files.map((f) => ({ ...f, file: f.path })))
  store.update(files)
  const memory = readMemory(options.memoryOf(root))
  store.recall(memory.files)
  store.isRecall = true
  const all = store.view()
  // Without a repository only files that some run used are of interest.
  const shown = repository ? all : all.filter((v) => Object.hasOwn(memory.files, v.path))
  return {
    older: files.length ? null : await suggestBase(root).catch(() => null), root, memory, report: buildReport(shown, {
      root, repo: path.basename(root), command: memory.last?.command ?? '', repository, moved: false, commit: commit?.slice(0, 7) ?? null, base: base ?? (commit ? 'HEAD' : repository ? 'an empty repository' : 'an empty folder'),
      epoch: 1, running: false, time: memory.last?.time ?? new Date().toISOString(), runs: memory.runs, unused: all.length - shown.length,
    }),
  }
}
