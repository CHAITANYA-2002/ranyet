/** Lines are 1-based, columns 0-based UTF-16 offsets, as in source maps. */
export interface Pos { readonly line: number; readonly col: number }

/**
 * statement: runs as one step. arrow: expression body of an arrow function. field: class field value.
 * branch: a part that runs only sometimes, such as one side of `?:`. optional: what follows a `?.`.
 * inline: a body on the same line as its header, in Python. none: never executes (types, imports, braces).
 */
export type RegionKind = 'statement' | 'arrow' | 'field' | 'branch' | 'optional' | 'inline' | 'none'

export interface Region {
  readonly id: number
  readonly kind: RegionKind
  /** Syntax type, or the role of a branch. A marker only counts for a region of the same type. */
  readonly type: string
  readonly start: Pos
  readonly end: Pos
  /** Enclosing region, or null. */
  readonly parent: number | null
  /** Path of conditions around it inside its function, for example `ie` for if, then else. */
  readonly guard: string
  /** Function declarations are hoisted: running their body says nothing about the code around them. */
  readonly hoisted?: boolean
  /** The statement that follows in the same block. If it ran, this one ran to its end. */
  readonly next?: number
  /** Last line of the part before the body, for `if`, loops and the like. */
  readonly head?: number
  /** A function that nothing in the file refers to. Engines may drop these. */
  readonly unused?: boolean
  /** Leaves its block early, so that what follows may no longer run. */
  readonly exits?: boolean
  /** Its value is made of constants alone, so it cannot stop halfway. */
  readonly whole?: boolean
  /** Name of the code object of an inline Python function. */
  readonly code?: string
  /** Line on which that code object begins. */
  readonly codeLine?: number
  /** Part of an expression that cannot always be watched: in Python, whose older versions tell nothing about it, and inside of an `assert`. */
  readonly soft?: boolean
  /** Fingerprint of everything around it that decides whether it runs. The same code with another one starts from scratch. */
  readonly path?: number | string
}

export interface Analysis {
  /** Pre-order: a region always comes after the region that contains it. */
  readonly regions: readonly Region[]
  /** For each line (index = line - 1), ids of the executable regions with code on it. */
  readonly lines: readonly (readonly number[])[]
  /** Places of the scripts of a page. The browser gets each of them on its own, so it may have seen only some. */
  readonly parts?: readonly (readonly [Pos, Pos])[]
}

/**
 * start: the region began. step: evaluation reached this later line of a long statement.
 * done: the statement ran to its end. line: Python reached this line. code: this Python function was entered.
 * alive: the script began to run, and its reports arrive. Without this, silence is no proof.
 * quiet: the code is there, but a marker would have changed what it does. It never reports.
 */
export type MarkKind = 'start' | 'step' | 'done' | 'line' | 'code' | 'alive' | 'quiet'

/** A marker planted in running code, described in terms of the original file. */
export interface Mark {
  readonly mark: MarkKind
  readonly type: string
  readonly guard: string
  /** Index of the marker of the region around it, in the same script. */
  readonly inside?: number
  /** Places in the original it may stand for, best first. `same`: the code there starts with the same word. */
  readonly at: readonly (Pos & { readonly same: boolean; /** Where the part ends, for Python: two of them can begin at one place. */ readonly end?: Pos })[]
}

export type Runtime = 'node' | 'browser' | 'python'
export type Language = 'js' | 'python'

export type LineState = 'ran' | 'partial' | 'never' | 'unsure' | 'neutral'

export interface ScriptRecord {
  readonly script: string
  readonly runtime: Runtime
  readonly file: string
  readonly text: string
  readonly marks: readonly Mark[]
}
export interface HitRecord { readonly script: string; readonly mark: number; readonly epoch: number }
/** The program read the text of a function with these markers in it, perhaps to run it somewhere else. */
export interface TakenRecord { readonly script: string; readonly marks: readonly number[] }

/** These markers can stay silent although their code runs. */
export interface BlurRecord { readonly script: string; readonly marks: readonly number[] }

/** An uncaught error came from this place. */
export interface ThrowRecord extends Pos { readonly file: string; readonly message: string; readonly epoch: number }

/** Code of a changed file ran, or may have run, without being followed. Its silent lines prove nothing. */
export interface UnclearRecord {
  readonly file: string
  readonly why: string
  /** Only a suspicion: it is void when a script whose name starts like this reported markers for the file. */
  readonly unless?: string
  /** Hash of the text that could not be followed. The doubt is then about that text alone. */
  readonly hash?: string
}

export type AgentNote =
  /** The agent is present in a process. */
  | { readonly note: 'hello'; readonly language: Language; readonly program?: string }
  /** Code of this repository runs in that process. */
  | { readonly note: 'active'; readonly language: Language }
  /** Something of this language could not be followed, so no silence of it is proof. */
  | { readonly note: 'blind'; readonly language: Language; readonly why: string }
  /** The process heard that the lights were cleared. `from` begins the names of its scripts. */
  | { readonly note: 'cleared'; readonly epoch: number; readonly from: string }
  /** The process listens on this port of the computer. */
  | { readonly note: 'port'; readonly port: number }

/** Written by the CLI, read by the agents inside each Node or Python process. */
export interface Control {
  readonly epoch: number
  readonly root: string
  /** Folder of the repository in which the command was started, '' for the top. */
  readonly cwd: string
  readonly files: Readonly<Record<string, ControlFile>>
}
export interface ControlFile {
  readonly hash: string
  /** Line ranges that can change the verdict of a changed line. */
  readonly ranges: readonly (readonly [number, number])[]
  /** First lines of statements that span several lines. */
  readonly long: readonly number[]
  /** Other files of the repository with the same name, which are easily confused with this one. */
  readonly twins: readonly string[]
}
