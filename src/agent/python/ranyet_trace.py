"""Reports the first time each line of a changed file runs. Python 3.8 or newer, standard library only.

This runs inside the user's program, so it keeps private copies of every function it needs (tests replace
functions such as open or time.sleep), never calls code of the program, and never lets an error out.
"""
import os
import sys

_before, _path = set(sys.modules), sys.path
# The user's PYTHONPATH comes before the standard library, and may hold a token.py or json.py of the program.
sys.path = [os.path.dirname(os.__file__)] + _path
try:
    import _thread
    import atexit
    import builtins
    import dis
    import importlib.machinery
    import importlib.util
    import io
    import json
    import re
    import socket
    import tokenize
    from ranyet_children import STARTS, hidden
finally:
    sys.path = _path

_open, _stat, _getpid, _realpath, _normcase = io.open, os.stat, os.getpid, os.path.realpath, os.path.normcase
_dumps, _loads, _compile, _start_thread, _join = json.JSONEncoder().encode, json.JSONDecoder().decode, builtins.compile, _thread.start_new_thread, os.path.join
_get_frame, _lock_type, _detect = sys._getframe, _thread.allocate_lock, tokenize.detect_encoding
_time, _random, _function = __import__("time").time, os.urandom, type(lambda: 0)
_id = object.__hash__  # id() raises an audit event, and this is asked for every call

_FRESH_SECONDS = 10
_JUST_SAVED = 1
# The same rules as in src/text.ts.
_GENERATED = re.compile(r"(^|/)(site-packages|node_modules|venv|__pycache__|\.(?!github/|config/)[^/]+)/|^(?!(.*/)?src/)(.*/)?(dist|build|out|coverage|vendor)/")
_CLOSING = re.compile(r"\s*[)\]},]")
_PLAIN = (str, int, float, bool, type(None))
_QUIET = (StopIteration, StopAsyncIteration, GeneratorExit, SystemExit, KeyboardInterrupt)
_ONLY_TREE = 0x400  # ast.PyCF_ONLY_AST, without loading the ast module into the program
_COROUTINE = 0x80 | 0x200  # code of `async def`
_WITH_BODY = ("If", "For", "AsyncFor", "While", "With", "AsyncWith", "ExceptHandler", "match_case")
_HEADS = ("test", "target", "iter", "items", "type", "pattern", "guard")
# With these a program or a framework says something. They are no accidents.
_MESSAGES = {"HTTPException", "Http404", "PermissionDenied", "CancelledError", "SkipTest", "Skipped", "Exit", "XFailed", "StopTest"}
_MANY_STEPS = 20000
_NO_PROOF = ("NOP", "NOT_TAKEN", "CACHE", "END_FOR", "POP_ITER")  # these only connect the parts of an expression


def _give_back():
    """Modules that only ranyet loaded make way where the program has files of the same name."""
    first = (getattr(sys, "argv", None) or [""])[0]
    folders = [first if os.path.isdir(first) else os.path.dirname(first)]
    for folder in _path:
        if os.path.exists(_join(folder, "os.py")):
            break
        folders.append(folder)
    names = {name.partition(".")[0] for name in set(sys.modules) - _before}
    taken = set()
    for folder in folders:
        try:
            found = {name for name in os.listdir(folder or ".") if name.partition(".")[0] in names}
        except OSError:
            continue
        taken.update(f.partition(".")[0] for f in found if f.endswith((".py", ".pyd", ".so")) or os.path.exists(_join(folder, f, "__init__.py")))
    for name in set(sys.modules) - _before:
        if name.partition(".")[0] in taken:
            del sys.modules[name]


_KNOWN = frozenset(sys.modules) - {"__main__"}
_give_back()


def _theirs(error):
    """A signal handler of the program can raise in the middle of this file, for example when time is up. That must go on."""
    step = error.__traceback__
    while step:
        if step.tb_frame.f_globals.get("__name__") not in _KNOWN:
            return True
        step = step.tb_next
    return False


def _describe(error):
    """Text of an error without running any code of the program."""
    name = type(error).__name__
    args = BaseException.__dict__["args"].__get__(error)
    words = [str(a) for a in args if type(a) in _PLAIN]
    return ("%s: %s" % (name, ", ".join(words)) if words else name).split("\n")[0][:200]


_LAZY = "__annotate__"  # Python 3.14 works out annotations later, in code with the lines of the assignments


def _executable_lines(code):
    if hasattr(code, "co_lines"):
        lines = {line for _, _, line in code.co_lines() if line}
    else:
        lines = {line for _, line in dis.findlinestarts(code) if line}
    for const in code.co_consts:
        if hasattr(const, "co_code") and const.co_name != _LAZY:
            lines |= _executable_lines(const)
    return lines


def _codes(code):
    yield code
    for const in code.co_consts:
        if hasattr(const, "co_code") and const.co_name != _LAZY:
            yield from _codes(const)


def _constants(code):
    """Plain values in the code, whatever tuple they are packed in."""
    found, todo = set(), list(code.co_consts)
    for value in todo:
        if type(value) in (tuple, frozenset):
            todo.extend(value)
        elif not hasattr(value, "co_code"):
            found.add((type(value).__name__, repr(value)))
    small = dis.opmap.get("LOAD_SMALL_INT")
    ops = code.co_code
    return found | {("int", str(ops[i + 1])) for i in range(0, len(ops), 2) if ops[i] == small}


def _children(node):
    for name in node._fields:
        value = getattr(node, name, None)
        for item in value if type(value) is list else (value,):
            if hasattr(item, "_fields"):
                yield item


def _until(node):
    """Last line of the header of a statement with a body."""
    last = getattr(node, "lineno", 0)
    for name in _HEADS:
        value = getattr(node, name, None)
        for item in value if type(value) is list else (value,):
            item = getattr(item, "optional_vars", None) or getattr(item, "context_expr", item)
            last = max(last, getattr(item, "end_lineno", None) or 0)
    return last


def _role(node, child, later=()):
    """The same rules as in ranyet_regions.py."""
    kind = type(node).__name__
    if kind == "IfExp":
        return "then" if child is node.body else "else" if child is node.orelse else None
    if kind == "BoolOp":
        return type(node.op).__name__.lower() if any(child is v for v in node.values[1:]) else None
    if kind in ("ListComp", "SetComp", "GeneratorExp"):
        return "each" if child is node.elt else None
    if kind == "DictComp":
        return "each" if child is node.key or child is node.value else None
    if kind == "comprehension":
        return "filter" if any(child is c for c in node.ifs) else "again" if child is node.iter and id(node) in later else None
    if kind == "Assert":
        return "message" if child is node.msg and child.lineno > node.lineno else None
    if kind == "Compare":
        return "chain" if any(child is c for c in node.comparators[1:]) and child.lineno > node.lineno else None
    if kind in ("Try", "TryStar"):
        return "body" if child is node.body[0] and child.lineno == node.lineno else None
    return "body" if kind in _WITH_BODY and node.body and child is node.body[0] and child.lineno <= _until(node) else None


def _parts(tree):
    """
    Parts of lines that run only sometimes: (role, node, the `return` it is the value of or None).
    Goes down without calling itself, because trees can be deep.
    """
    todo, later = [(tree, None)], set()
    while todo:
        node, given = todo.pop()
        kind = type(node).__name__
        later.update(id(g) for g in (getattr(node, "generators", None) or ())[1:])
        for child in _children(node):
            role = _role(node, child, later)
            back = node if kind == "Return" else given if role in ("then", "else", "and", "or") else None
            if role:
                yield role, child, back
            todo.append((child, back))


def _column(row, offset):
    return offset if row.isascii() else len(row.encode("utf-8")[:offset].decode("utf-8", "ignore").encode("utf-16-le")) // 2


class _Text:
    """One exact text of a file, as it was compiled."""

    def __init__(self, script, text, code, tree):
        self.script = script
        self.text = text
        lines = sorted(_executable_lines(code))
        self.codes = {}
        self.marks = [{"mark": "line", "type": "", "guard": "", "at": [{"line": n, "col": 0, "same": True}]} for n in lines]
        self.index = {n: i for i, n in enumerate(lines)}
        self.entries = {}
        for c in _codes(code):
            place = (c.co_name, c.co_firstlineno)
            self.codes[c] = True
            if place not in self.entries:
                self.entries[place] = len(self.marks)
                self.marks.append({"mark": "code", "type": c.co_name, "guard": "", "at": [{"line": c.co_firstlineno, "col": 0, "same": True}]})
        self.parts = []   # (first line, column, last line, column, index of the marker, is a jump itself)
        self.by_line = {}  # line -> the parts on it
        self.given = {}   # place of a `return` -> [(constant, index of the marker)]
        self.wanted = {}  # id of a code object -> (code object, {offset of an instruction: indexes of markers})
        if tree is not None and hasattr(code, "co_positions"):
            rows = text.split("\n")
            for role, node, back in _parts(tree):
                if back is not None and type(node).__name__ == "Constant":
                    self.given.setdefault((back.lineno, back.end_lineno, back.col_offset, back.end_col_offset), []).append((node.value, len(self.marks)))
                part = (node.lineno, node.col_offset, node.end_lineno, node.end_col_offset, len(self.marks), type(node).__name__ in ("Continue", "Break"))
                self.parts.append(part)
                for n in range(part[0], part[2] + 1):
                    self.by_line.setdefault(n, []).append(part)
                place = {"line": node.lineno, "col": max(1, _column(rows[node.lineno - 1], node.col_offset)), "same": True}
                if role != "body":
                    place["end"] = {"line": node.end_lineno, "col": max(2, _column(rows[node.end_lineno - 1], node.end_col_offset))}
                self.marks.append({"mark": "start", "type": role, "guard": "", "at": [place]})
            found = {i for c in self.codes for all_of in self.steps(c).values() for i in all_of}
            for part in self.parts:
                if part[4] not in found:
                    self.marks[part[4]]["mark"] = "quiet"  # the compiler left nothing of it that could be seen
        self.seen = set()

    def steps(self, code):
        """Instructions that show that a part ran, for the parts in this code object."""
        known = self.wanted.get(_id(code))
        if known and known[0] is code:
            return known[1]
        result = {}
        if self.parts:
            returns, ops, folded = dis.opmap.get("RETURN_CONST"), code.co_code, {}
            for i, (first, last, start, end) in enumerate(code.co_positions()):
                if first is None or last is None or start is None or end is None:
                    continue
                name = dis.opname[ops[i * 2]]
                if "JUMP" in name or name in _NO_PROOF:
                    # The way back to the top of a comprehension has the place of its result. But `continue` is a jump itself.
                    alone = [p[4] for p in self.by_line.get(first, ()) if p[5] and (p[0], p[2], p[1], p[3]) == (first, last, start, end)] if name.startswith("JUMP") else []
                    if alone:
                        result[i * 2] = alone
                    continue
                near = self.by_line.get(first, ())
                inside = [p[4] for p in near if (p[0], p[1]) <= (first, start) and (last, end) <= (p[2], p[3])]
                if inside:
                    result[i * 2] = inside
                elif returns is not None and ops[i * 2] == returns and ops[i * 2 - 2 if i else 0] != dis.EXTENDED_ARG:
                    # Python 3.12 and 3.13 merge `return` with its constant, and only the place of the `return` is left.
                    value = code.co_consts[ops[i * 2 + 1]]
                    for constant, index in self.given.get((first, last, start, end), ()):
                        if type(constant) is type(value) and constant == value:
                            folded.setdefault(i * 2, []).append(index)
            for offset, all_of in folded.items():
                if len(all_of) == 1:  # two equal constants in one `return` cannot be told apart
                    result.setdefault(offset, []).append(all_of[0])
        self.wanted[_id(code)] = (code, result)
        return result

    def fits(self, code, just_saved):
        """Whether `code` can be this text after a tool such as pytest or Streamlit changed the syntax tree a little."""
        mine = {(c.co_name, c.co_firstlineno): c for c in self.codes}
        theirs = {(c.co_name, c.co_firstlineno): c for c in _codes(code)}
        if code.co_name == "<module>" and len(mine) != len(theirs) or not all(p in mine for p in theirs):
            return False
        # Tools add imports on line 1 and can report the closing bracket of a long call.
        rows = self.text.split("\n")
        if any(n > len(rows) or not _CLOSING.match(rows[n - 1]) for n in _executable_lines(code) if n > 1 and n not in self.index):
            return False
        # A file that was saved this very moment can be newer than the code. Tools add names and values, they take none away.
        return not just_saved or all(set(mine[p].co_names) <= set(c.co_names) and _constants(mine[p]) <= _constants(c) for p, c in theirs.items())


class Tracer:
    def __init__(self, folder):
        self.control_file = _join(folder, "control.json")
        self.spool = _join(folder, "spool")
        self.lock = _lock_type()
        self.stamp = None
        self.control = None
        self.unsent = []   # records that could not be written yet
        self.owed = []     # what ran while the stack was too full to report it, or even to call `append`
        self.names = {}    # code filename -> repo path, "" for a file without changes so far, None for all others
        self.texts = {}    # code filename -> list of _Text, newest last
        self.owners = {}   # id of a code object -> (code object, _Text or None)
        self.were_clean = set()  # code filenames whose first text was never read
        self.said = set()
        self.count = 0
        self.rename()
        self.known_stamp, self.known_codes = None, {}  # texts of changed files, by what they are compiled to
        self.epoch = 0
        self.on_new_epoch = lambda: None
        self.read_control()
        self.epoch = self.control["epoch"]

    # ---- talking to the CLI
    def rename(self):
        """Interpreters in one process share its id, so that alone would mix up their records."""
        self.id = "%d-%s" % (_getpid(), _random(4).hex())

    def write(self, record):
        self.unsent.append(_dumps(record) + "\n")
        self.send()

    def send(self):
        """What cannot be written now, for example with too many open files, waits for the next time."""
        if not self.unsent:
            return
        locked = []
        try:
            # One step in C: a signal handler that raises cannot come between taking the lock and knowing about it.
            locked.extend(map(self.lock.acquire, (True,), (1,)))
            if locked[0]:
                count = len(self.unsent)
                with _open(_join(self.spool, "python-%s.jsonl" % self.id), "a", encoding="utf-8") as out:
                    out.write("".join(self.unsent[:count]))
                del self.unsent[:count]
        except Exception as error:
            if _theirs(error):
                raise
        finally:
            if locked and locked[0]:
                self.lock.release()

    def say_once(self, key, record):
        if key in self.said:
            return
        try:
            self.said.add(key)  # first, because writing can lead back to here
            self.write(record)
        except BaseException:
            self.said.discard(key)  # a signal handler raised before it was written
            raise

    def settle(self):
        while self.owed:
            code, line = self.owed.pop()
            if line is not None and line < 0:
                self.step(code, -1 - line)
            elif line is not None:
                self.line(code, line)
            elif self.owner(code):
                self.unclear(code.co_filename, "It ran while the stack was full.")
        self.send()

    def note(self, **values):
        self.say_once(_dumps(values), dict(values, t="note"))

    def lost(self, why):
        self.note(note="blind", language="python", why=why)

    def read_control(self):
        try:
            stamp = _stat(self.control_file).st_mtime_ns
            if stamp != self.stamp:
                with _open(self.control_file, encoding="utf-8") as src:
                    self.control = _loads(src.read())
                self.stamp = stamp
        except (OSError, ValueError) as error:
            if _theirs(error):
                raise
            # Otherwise it is being replaced right now: keep the last one.

    # ---- which file and which text a code object belongs to
    def repo_path(self, filename):
        known = self.names.get(filename, "")
        if known != "":
            return known
        found = None
        if filename and not filename.startswith("<") and filename.endswith(".py"):
            self.read_control()
            real, root = _realpath(filename), _realpath(self.control["root"])
            full, base = _normcase(real), _normcase(root).rstrip(os.sep) + os.sep
            if full.startswith(base):
                relative = real[len(base):].replace(os.sep, "/")
                library = _GENERATED.search(relative)
                if not library:
                    self.note(note="active", language="python")
                files = self.control["files"]
                if relative in files:
                    found = relative
                else:
                    same = [f for f in files if f.lower() == relative.lower()]
                    if same and self.same_file(_join(root, same[0]), real):
                        found = same[0]
                    elif not library:
                        found = relative if self.is_fresh(real) else ""  # it can still be edited and loaded again
        self.names[filename] = found
        return found

    @staticmethod
    def same_file(a, b):
        try:
            x, y = _stat(a), _stat(b)
            return (x.st_ino, x.st_dev) == (y.st_ino, y.st_dev)
        except OSError as error:
            if _theirs(error):
                raise
            return False

    @staticmethod
    def is_fresh(full, seconds=_FRESH_SECONDS):
        try:
            return _time() - _stat(full).st_mtime < seconds
        except OSError as error:
            if _theirs(error):
                raise
            return False

    def register(self, filename):
        """Reads the file as it is now. The same text keeps its record."""
        known = self.texts.setdefault(filename, [])
        try:
            with _open(filename, "rb") as raw:
                data = raw.read()
            encoding, _ = _detect(io.BytesIO(data).readline)
            text = io.TextIOWrapper(io.BytesIO(data), encoding).read()
            for t in known:
                if t.text == text:
                    known.remove(t)
                    known.append(t)
                    return t
            self.count += 1
            try:
                tree = _compile(text, filename, "exec", _ONLY_TREE, dont_inherit=True)
            except (RecursionError, MemoryError):
                tree = None
            made = _Text("py-%s-%d" % (self.id, self.count), text, _compile(text, filename, "exec", dont_inherit=True), tree)
        except (OSError, SyntaxError, ValueError, LookupError) as error:
            if _theirs(error):
                raise
            return None
        self.write({"t": "script", "script": made.script, "runtime": "python", "file": self.names[filename], "text": text, "marks": made.marks})
        known.append(made)
        return made

    def owner(self, code):
        """The text a code object was made from, or None when that is not certain."""
        known = self.owners.get(_id(code))
        if known and known[0] is code:
            return known[1]
        filename = code.co_filename
        path, starts = self.repo_path(filename), code.co_name == "<module>"
        if path == "":
            self.were_clean.add(filename)
        latest = self.register(filename) if path and (starts or not self.texts.get(filename)) else None
        if path is None:
            return None
        found = self.find(code, latest) if path else None
        if path and not found:
            self.unclear(filename, "The code that ran differs from this file.")
        # The functions of a module belong to the same text, however often the file is saved before they run.
        for c in _codes(code) if starts and (found or path == "") else (code,):
            self.owners[_id(c)] = (c, found)
        return found

    def find(self, code, latest):
        name = code.co_filename
        texts = self.texts.get(name, [])
        for t in reversed(texts):
            if code in t.codes:
                return t
        if code.co_name != "<module>":
            latest = texts[0] if len(texts) == 1 and name not in self.were_clean else None
        return latest if latest and latest.fits(code, self.is_fresh(name, _JUST_SAVED)) else None

    def unclear(self, filename, why):
        self.unclear_file(self.names[filename], why)

    def unclear_file(self, file, why):
        self.say_once("unclear " + file, {"t": "unclear", "file": file, "why": why})

    def hooked(self, function):
        """Python reports nothing about functions that it calls itself as a hook."""
        code = getattr(getattr(function, "__func__", function), "__code__", None)
        if code is not None and self.repo_path(code.co_filename):
            self.unclear(code.co_filename, "Python calls a function of it as a hook, and reports nothing about that.")

    # ---- what ran
    def mark(self, text, index):
        if index is None or index in text.seen:
            return
        self.write({"t": "hit", "script": text.script, "mark": index, "epoch": self.epoch})
        text.seen.add(index)

    def enter(self, code):
        text = self.owner(code)
        if text:
            self.mark(text, text.entries.get((code.co_name, code.co_firstlineno)))
            if text.parts and code not in text.codes:
                # Tools such as pytest rewrite a function. What they left out of it can never report.
                here = {i for all_of in text.steps(code).values() for i in all_of}
                for c in text.codes:
                    if c.co_name == code.co_name and c.co_firstlineno == code.co_firstlineno:
                        self.blur(text, {i for all_of in text.steps(c).values() for i in all_of} - here)
        return text

    def blur(self, text, marks):
        """These markers may stay silent although their code runs."""
        if marks:
            self.say_once("blur %s %s" % (text.script, sorted(marks)), {"t": "blur", "script": text.script, "marks": sorted(marks)})

    def step(self, code, offset):
        text = self.owner(code)
        for index in text.steps(code).get(offset, ()) if text else ():
            self.mark(text, index)

    def line(self, code, line):
        text = self.owner(code)
        if text:
            self.mark(text, text.index.get(line))

    def left(self, frame, error):
        """An error ends this frame. It counts when no code of the repository is left that could still catch it."""
        if not self.is_message(error) and self.is_last(frame):
            self.threw(error)

    def is_last(self, frame):
        if not self.is_own(frame.f_code):
            return False
        above = frame.f_back
        # A task keeps its error for whoever awaits it, and that is nobody's frame yet.
        if frame.f_code.co_flags & _COROUTINE and (above is None or above.f_globals.get("__name__") in ("asyncio.events", "asyncio.runners")):
            return False
        while above:
            if self.is_own(above.f_code):
                return False
            above = above.f_back
        return True

    def foreign(self, code):
        """Code without a file of its own, such as `exec(open("plugin.py").read())`, can be the text of a changed file."""
        self.read_control()
        if self.known_stamp != self.stamp:
            stamp, codes = self.stamp, {}
            for name in self.control["files"]:
                if name.endswith(".py"):
                    try:
                        with _open(_join(self.control["root"], name), "rb") as raw:
                            made = _compile(raw.read(), "<ranyet>", "exec", dont_inherit=True)
                        if len(made.co_code) > 20:
                            codes[made.co_code] = name
                    except (OSError, SyntaxError, ValueError, RecursionError, MemoryError) as error:
                        if type(error) is not RecursionError and _theirs(error):
                            raise
            self.known_stamp, self.known_codes = stamp, codes
        name = self.known_codes.get(code.co_code)
        if name:
            self.unclear_file(name, "Its text was run under another name.")

    @staticmethod
    def is_message(error):
        return issubclass(type(error), _QUIET) or any(kind.__name__ in _MESSAGES for kind in type(error).__mro__)

    def is_own(self, code):
        """Whether a code object belongs to the repository. Asked often, so the answer is looked up only once."""
        name = code.co_filename
        return (self.names[name] if name in self.names else self.repo_path(name)) is not None

    def threw(self, error):
        self.report(self.place_of(error.__traceback__), _describe(error))

    def place_of(self, step):
        """The line on which an error began, or the one nearest to it in a changed file."""
        place = None
        while step:
            name = self.names.get(step.tb_frame.f_code.co_filename)
            place = (name, step.tb_lineno) if name else place
            step = step.tb_next
        return place

    def report(self, place, text):
        if not place:
            return
        name, line = place
        self.say_once((name, line, self.epoch), {"t": "throw", "file": name, "line": line, "col": 0, "message": text, "epoch": self.epoch})

    def check_epoch(self):
        self.read_control()
        if self.control["epoch"] == self.epoch:
            return
        self.epoch = self.control["epoch"]
        for texts in list(self.texts.values()):
            for t in texts:
                t.seen = set()
        self.on_new_epoch()
        self.note(note="cleared", epoch=self.epoch, **{"from": "py-" + self.id})


class _Watcher:
    """Notices "Clear the lights". Stops around fork, because forking with threads is unsafe."""

    def __init__(self, tracer):
        self.tracer = tracer
        self.stop = None
        self.done = None

    def start(self):
        self.stop, self.done = _lock_type(), _lock_type()
        self.stop.acquire()
        self.done.acquire()
        try:
            _start_thread(self.run, (self.stop, self.done))
        except RuntimeError:
            self.stop = None

    def run(self, stop, done):
        try:
            while not stop.acquire(True, 0.2):
                try:
                    self.tracer.check_epoch()
                except Exception:
                    pass
        except BaseException:
            pass
        finally:
            done.release()

    def pause(self):
        if self.stop is not None:
            self.stop.release()
            self.done.acquire(True, 1)
            self.stop = None


def _use_monitoring(tracer):
    """Python 3.12+: each line reports once and is then switched off, so running code stays fast."""
    mon = sys.monitoring
    tool = next((i for i in (4, 3) if mon.get_tool(i) is None), None)
    if tool is None:
        return False
    mon.use_tool_id(tool, "ranyet")
    line_event, step_event = mon.events.LINE, mon.events.INSTRUCTION
    set_local, disable = mon.set_local_events, mon.DISABLE

    # KeyboardInterrupt is no Exception: it belongs to the program and goes on.
    armed = []  # code in which single instructions are watched
    late = []   # filled when another tool joins

    def rearm():
        """Python loses the instruction events of one tool when `sys.settrace` joins, for example in a debugger."""
        count = len(late)
        for code in armed:
            set_local(tool, code, 0)
            set_local(tool, code, line_event | step_event)
        del late[:count]
        tracer.hooked(sys.gettrace())
        tracer.hooked(sys.getprofile())

    _on_events(("sys.settrace", "sys.setprofile"), lambda: late.append(1))

    def on_start(code, _offset):
        try:
            if late:
                rearm()
            name = code.co_filename
            if name[:1] == "<":
                if code.co_name == "<module>" and tracer.control["files"]:
                    tracer.foreign(code)
                return disable
            if tracer.names.get(name, "") is None:
                return disable
            text = tracer.enter(code)
            if text:
                steps = text.steps(code)
                if steps:
                    armed.append(code)
                set_local(tool, code, line_event | step_event if steps else line_event)
        except Exception as error:
            if type(error) is not RecursionError and _theirs(error):
                raise
            tracer.owed += ((code, None),)
            return None
        return disable

    def on_step(code, offset):
        try:
            tracer.step(code, offset)
        except Exception as error:
            if type(error) is not RecursionError and _theirs(error):
                raise
            tracer.owed += ((code, -1 - offset),)
        return disable

    def on_line(code, line):
        try:
            if late:
                rearm()
            tracer.line(code, line)
            # Where a line begins, Python tells about the line only, and leaves out the instruction the first time.
            tracer.step(code, _get_frame(1).f_lasti)
        except Exception as error:
            if type(error) is not RecursionError and _theirs(error):
                raise
            tracer.owed += ((code, line),)
        return disable

    def on_unwind(code, _offset, error):
        try:
            if tracer.names.get(code.co_filename, "") is not None:
                tracer.left(_get_frame(1), error)
        except Exception as other:
            if _theirs(other):
                raise

    mon.register_callback(tool, mon.events.PY_START, on_start)
    mon.register_callback(tool, line_event, on_line)
    mon.register_callback(tool, step_event, on_step)
    mon.register_callback(tool, mon.events.PY_UNWIND, on_unwind)
    mon.set_events(tool, mon.events.PY_START | mon.events.PY_UNWIND)
    tracer.on_new_epoch = mon.restart_events
    return True


class _Bell(str):
    """Audit hooks see many events per call. A dict of these has a `get` written in C: Python code runs for the wanted ones only."""
    __hash__ = str.__hash__

    def __eq__(self, _other):
        try:
            self.ring()
        except Exception as error:
            if _theirs(error):
                raise
        return False


def _on_events(names, ring):
    bells = {_Bell(name): None for name in names}
    for bell in bells:
        bell.ring = ring
    sys.addaudithook(bells.get)


def _use_settrace(tracer):
    """Python 3.8 to 3.11 have one slot for a tracer per thread, so others must be let in beside this one."""
    real_set, real_get, all_frames = sys.settrace, sys.gettrace, sys._current_frames
    others = _thread._local()
    ready = {}  # id of code -> its tracer, None when there is nothing left to see. `owners` keeps the ids valid
    again = []  # what to put back for a new epoch
    stepping = set()  # ids of code in which single instructions are still of interest

    def follow(code):
        """The tracer for the frames of one code object. It runs for every line, so it asks for the line number only."""
        text = tracer.owner(code)
        steps = dict(text.steps(code)) if text else {}
        every, budget, flying = dict(steps), _MANY_STEPS, None
        lines = _own_lines(code) if text else set()
        if len(lines) > 1 and code.co_name != "<module>":
            lines.discard(code.co_firstlineno)  # the `def` itself runs outside
        rest = {n for n in lines if n in text.index}

        def small(frame, event, arg):
            nonlocal flying
            if event == "line":
                flying = None  # the program caught it
                if frame.f_lineno in rest:
                    saw(frame)
                elif not rest and not steps:
                    rested(frame)
            elif event == "opcode":
                if steps:
                    stepped(frame)
            elif event == "exception":
                # Only its name and place are kept: holding the error itself would keep everything alive that it knows.
                flying = None if tracer.is_message(arg[1]) else (_id(frame), tracer.place_of(arg[2]), _describe(arg[1]))
                frame.f_trace_lines = True  # the next line tells whether the program caught it
            elif event == "return" and flying is not None:
                (owner, place, text_of), flying = flying, None
                if owner == _id(frame) and arg is None:
                    threw(frame, place, text_of)
            return small

        def saw(frame):
            line = frame.f_lineno
            try:
                tracer.mark(text, text.index[line])
            except Exception as error:
                if type(error) is not RecursionError and _theirs(error):
                    raise
                tracer.owed += ((code, line),)
            rest.discard(line)
            rested(frame)

        def rested(frame):
            if steps:
                return
            stepping.discard(_id(code))
            # Another tracer can share this frame, and then its events must go on.
            if frame.f_trace is small:
                frame.f_trace_opcodes = False
                if not rest:
                    frame.f_trace_lines = False
            if not rest:
                ready[_id(code)] = None

        def stepped(frame):
            """Costs time for every instruction, so a part that stays silent for long is given up."""
            nonlocal budget
            budget -= 1
            try:
                if frame.f_lasti in steps:
                    tracer.step(code, frame.f_lasti)
                    seen = set(every[frame.f_lasti])
                    for offset in [k for k, v in steps.items() if seen.issuperset(v)]:
                        del steps[offset]
                if budget < 0 and steps:
                    tracer.blur(text, {i for v in steps.values() for i in v} - text.seen)
                    steps.clear()
            except Exception as error:
                if type(error) is not RecursionError and _theirs(error):
                    raise
            rested(frame)

        def anew():
            nonlocal budget
            rest.update(wanted)
            steps.update(every)
            budget = _MANY_STEPS
            ready[_id(code)] = small
            if steps:
                stepping.add(_id(code))

        wanted = frozenset(rest)
        if steps:
            stepping.add(_id(code))
        ready[_id(code)] = small if rest or steps else None
        if rest or steps:
            again.append(anew)
        return ready[_id(code)]

    def threw(frame, place, text):
        try:
            if place and tracer.is_last(frame):
                tracer.report(place, text)
        except Exception as error:
            if _theirs(error):
                raise

    def watch_steps(frame):
        """Single instructions are asked for only when no other tracer would get them as well."""
        code = frame.f_code
        if _id(code) in stepping:
            if getattr(others, "current", None) is None:
                frame.f_trace_opcodes = True
            else:
                give_up(code)

    def give_up(code):
        text = tracer.owner(code)
        tracer.blur(text, {i for v in text.steps(code).values() for i in v} - text.seen)

    def resume(code):
        known = ready.get(_id(code), ready)
        return follow(code) if known is ready else known

    def on_call(frame, _event, _arg):
        code = frame.f_code
        name = code.co_filename
        if name[:1] == "<" and code.co_name == "<module>" and tracer.control["files"]:
            tracer.foreign(code)
        if name[:1] == "<" or tracer.names.get(name, "") is None:
            return None
        known = ready.get(_id(code), ready)
        if known is not ready:
            watch_steps(frame)
            return known
        try:
            tracer.enter(code)
            known = follow(code)
            watch_steps(frame)
            return known
        except Exception as error:
            if type(error) is not RecursionError and _theirs(error):
                raise
            tracer.owed += ((code, None),)
            return None

    def ours(function):
        return type(function) is _function and function.__globals__ is globals()

    def attach(frame):
        """Lets both tracers see a frame that is running already."""
        code, theirs = frame.f_code, frame.f_trace
        known = tracer.owners.get(_id(code))
        text = known[1] if known and known[0] is code else None
        if text:
            frame.f_trace_lines = True
        if theirs is None or not ours(theirs):
            mine = resume(code) if text else None
            watch_steps(frame)
            frame.f_trace = mine if theirs is None else pair(mine, theirs)

    def attach_all(frame):
        while frame:
            attach(frame)
            frame = frame.f_back

    def robbed(frame):
        """A program can put its own tracer into a frame at any time. The lines since then went by unseen."""
        code = frame.f_code
        if tracer.names.get(code.co_filename) and frame.f_trace is not None and not ours(frame.f_trace):
            tracer.unclear(code.co_filename, "Another tracer took over while it ran.")

    def revive():
        # When the stack overflows inside a tracer, Python drops it without a word.
        if getattr(others, "on", False) and real_get() is None:
            who = "coverage took over tracing" if "coverage" in sys.modules else "Python switched tracing off after an error"
            others.on = False  # writing leads back to here
            try:
                tracer.lost(who + ". Python 3.12 and newer do not have this limit")
            except BaseException:
                others.on = True  # a signal handler raised, so it is said the next time
                raise
            others.current = None
            real_set(on_call)
            others.on = True
            attach_all(_get_frame(1))

    def resting():
        return getattr(others, "current", None) is None

    def pair(mine, theirs):
        """Two tracers for one frame. Theirs rests after sys.settrace(None), as it would without ranyet."""
        def inner(frame, event, arg):
            nonlocal mine, theirs
            if mine is not None:
                mine = mine(frame, event, arg)
            if resting():
                return inner
            # Debuggers go on in the caller only when nobody else follows it.
            caller = frame.f_back if event == "return" else None
            if caller and ours(caller.f_trace) and caller.f_trace.__name__ == "small":
                caller.f_trace = None
            theirs = later(theirs(frame, event, arg), theirs)
            if caller:
                attach(caller)
            if resting():  # a debugger that leaves takes the tracers of all frames with it
                attach_all(frame)
                return frame.f_trace
            return inner
        return inner

    def later(answer, before):
        return before if answer is None else answer

    def both(theirs):
        def combined(frame, event, arg):
            if frame.f_globals is globals():
                return None  # the program must not see how ranyet works
            mine = on_call(frame, event, arg)
            if frame.f_back:
                robbed(frame.f_back)
                attach(frame.f_back)
            other = theirs(frame, event, arg)
            if resting():
                attach_all(frame.f_back)
            return mine if other is None else pair(mine, other)
        return combined

    def settrace(function):
        others.current = function
        frame = _get_frame(1)
        robbed(frame)
        if function is None:
            real_set(on_call)
        elif type(function).__name__ == "function" or type(function).__name__ == "method":
            attach_all(frame)
            real_set(both(function))
        else:
            tracer.lost("another tool such as coverage took over tracing. Python 3.12 and newer do not have this limit")
            real_set(function)
        others.on = True

    def gettrace():
        now = real_get()
        return getattr(others, "current", None) if ours(now) else now

    def start_new_thread(function, args, kwargs=None):
        def begin(*a, **k):
            if real_get() is None:
                real_set(on_call)
                others.on = True
            try:
                return function(*a, **k)
            finally:
                revive()
        return _start_thread(begin, args, kwargs or {})

    def import_seen():
        revive()
        # coverage's fast tracer is written in C and installs itself without asking sys.settrace.
        module = sys.modules.get("coverage")
        current = getattr(getattr(module, "Coverage", None), "current", None)
        if current is not None and current() is not None:
            tracer.lost("coverage took over tracing. Python 3.12 and newer do not have this limit")

    def new_epoch():
        for anew in list(again):
            anew()
        for frame in all_frames().values():
            attach_all(frame)

    tracer.on_tick, tracer.on_new_epoch = import_seen, new_epoch
    # `threading` finds these two when it is loaded, so its own settrace needs no change.
    sys.settrace, sys.gettrace, _thread.start_new_thread = settrace, gettrace, start_new_thread
    if "threading" in sys.modules:
        sys.modules["threading"]._start_new_thread = start_new_thread
    # These happen often enough to notice the loss soon.
    _on_events(("open", "import", "compile", "exec", "sys._getframe", "os.listdir", "os.scandir", "socket.connect"), revive)
    real_set(on_call)
    others.on = True


def _own_lines(code):
    if hasattr(code, "co_lines"):
        return {line for _, _, line in code.co_lines() if line}
    return {line for _, line in dis.findlinestarts(code) if line}


def _watch_ports(tracer):
    real = socket.socket.listen

    def listen(self, *args):
        result = real(self, *args)
        try:
            address = self.getsockname()
            if isinstance(address, tuple):
                tracer.note(note="port", port=address[1])
        except Exception:
            pass
        return result

    socket.socket.listen = listen


def _watch_children(tracer):
    def on_event(event, args):
        if event not in STARTS:
            return
        try:
            program, words, env = ("sh", args[0], None) if event == "os.system" else [args[i] for i in STARTS[event]]
            for language, why in hidden(program, words, env):
                tracer.note(note="blind", language=language, why=why)
        except Exception as error:
            if _theirs(error):
                raise

    waiting = [on_event]
    # The real hook costs time, so it joins at the first of these events. Python then calls it for that one as well.
    _on_events(STARTS, lambda: waiting and sys.addaudithook(waiting.pop()))


def boot(folder, own_file):
    """Called by the generated sitecustomize.py. Afterwards a real sitecustomize gets its turn."""
    try:
        tracer = Tracer(folder)
        if tracer.control:
            _begin(tracer)
            _watch_children(tracer)
    except Exception:
        pass
    _run_original(own_file)


def _begin(tracer):
    tracer.on_tick = lambda: None
    tracer.note(note="hello", language="python", program=sys.executable or "")
    check = tracer.check_epoch

    def tick():
        tracer.on_tick()
        tracer.settle()
        check()

    tracer.check_epoch = tick
    if not (hasattr(sys, "monitoring") and _use_monitoring(tracer)):
        _use_settrace(tracer)
    _watch_ports(tracer)
    watcher = _Watcher(tracer)
    watcher.start()

    def in_child():
        tracer.lock = _lock_type()
        tracer.rename()
        tracer.said, tracer.unsent = set(), []
        for texts in tracer.texts.values():
            for t in texts:
                t.seen = set()
        watcher.start()

    if hasattr(os, "register_at_fork"):
        os.register_at_fork(before=watcher.pause, after_in_parent=watcher.start, after_in_child=in_child)
    atexit.register(tick_quietly, tracer)


def tick_quietly(tracer):
    try:
        tracer.on_tick()
        # Python keeps the error that ended the program here.
        error = getattr(sys, "last_value", None)
        if isinstance(error, BaseException) and not tracer.is_message(error):
            tracer.threw(error)
        tracer.settle()
        if tracer.unsent:  # whoever holds the lock for so long will not give it back
            tracer.lock = _lock_type()
            tracer.send()
    except Exception:
        pass


def _run_original(own_file):
    here = os.path.dirname(os.path.abspath(own_file))
    paths = [p for p in sys.path if os.path.abspath(p or ".") != here]
    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", paths)
    if spec and spec.loader:
        spec.loader.exec_module(importlib.util.module_from_spec(spec))
