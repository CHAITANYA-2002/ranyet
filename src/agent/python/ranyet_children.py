"""Tells which code a new process can run without ranyet noticing, from its command line and environment."""
import os
import re

environ = os.environ

_PYTHON = re.compile(r"(python[\d.]*[tw]?|pypy[\d.]*|pyw?)(\.exe)?$", re.I)
_NODE = re.compile(r"node(js)?(\.exe)?$", re.I)
_PYTHON_INSIDE = re.compile(r"""(?:^|[\s"'\\/&|;(=])(?:python[\d.]*[tw]?|pypy[\d.]*|pyw?)(?:\.exe)?["']?(?=\s)""", re.I)
_OTHER_ENGINE = re.compile(r"""(?:^|[\s"'\\/&|;(=])(?:bunx?|deno|workerd)(?:\.exe)?(?=["'\s]|$)""", re.I)
# What ranyet needs in the environment of a new process: the variable, and a word in it that shows it is there.
_VARIABLES = (("python", "PYTHONPATH", "ranyet-"), ("js", "NODE_OPTIONS", "ranyet-hook"))
# Where the program, its arguments and its environment are in each audit event.
STARTS = {"subprocess.Popen": (0, 1, 3), "os.posix_spawn": (0, 1, 2), "os.exec": (0, 1, 2), "os.spawn": (1, 2, 3), "os.system": ()}


def _plain(value):
    """The text of an argument, without running any code of the program."""
    kind = type(value)
    if issubclass(kind, bytes):
        return bytes.decode(value, "utf-8", "replace")
    return str.__str__(value) if issubclass(kind, str) else str(value) if kind.__module__.startswith("pathlib") else ""


def _words(args):
    if type(args) in (list, tuple):
        return [_plain(a) for a in args]
    return [w.replace('"', "") for w in re.findall(r'(?:"[^"]*"|[^\s"])+', _plain(args))]


def _isolated(words):
    """Whether the options of a Python command contain -I, -E or -S, which keep ranyet out."""
    words = iter(words)
    for word in words:
        if word[:1] != "-" or word[:2] in ("-", "--"):
            return False
        for i, letter in enumerate(word[1:], 2):
            if letter in "IES":
                return True
            if letter in "cm":
                return False
            if letter in "WX":
                if i == len(word):
                    next(words, None)
                break
    return False


def _variable(env, name):
    if env is None or type(env) is type(environ):
        return _plain((environ if env is None else env).get(name))
    if not issubclass(type(env), dict):
        return ""
    return _plain(dict.get(env, name) or dict.get(env, name.encode()))


def hidden(program, args, env):
    """Which languages a new process can run without ranyet noticing, and why."""
    words = _words(args)
    program = _plain(program) or (words[0] if words else "")
    name = re.split(r"[\\/]", program)[-1]
    python, node = _PYTHON.match(name), _NODE.match(name)
    for language, key, tag in _VARIABLES:
        if tag not in _variable(env, key) and not (node if language == "python" else python):
            yield language, "a child process was started with its own environment"
    if python and _isolated(words[1:]):
        yield "python", "Python was started with -I, -E or -S, which keeps ranyet out"
    if python or node:
        return
    # A shell, or a tool that starts something else: its command line may say more.
    line = program + " " + " ".join(words)
    if any(_isolated(_words(line[m.end():])) for m in _PYTHON_INSIDE.finditer(line)):
        yield "python", "Python was started with -I, -E or -S, which keeps ranyet out"
    if _OTHER_ENGINE.search(line):
        yield "js", "a program that ranyet cannot look into was started, such as Bun or Deno"
    for language, key, tag in _VARIABLES:
        given = re.findall(key + r"=([^&|;\n]*)", line)
        if any(key not in value and tag not in value for value in given) or re.search(r"\benv\s+(-i|-)\s|(\bunset\s+|\s-u\s*|--unset=)" + key, line):
            yield language, "a command changes %s, which ranyet needs" % key
