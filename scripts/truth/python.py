"""Accuracy check for Python: python scripts/truth/python.py [library] [--show]

Modules of the standard library are copied into a repository. One copy gets a counter in front of every statement
and in every side of every condition, and runs without ranyet. The other one runs under ranyet as it is. Then each
line with such a point must agree: "ran" needs every point of the line reached, "never" none, "partial" some.
Uses nothing of ranyet's own analysis.
"""
import ast
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "..", "..", "dist", "cli.js")
LIBRARIES = {
    "textwrap": "import textwrap_ as m\nprint(m.fill('hello big world ' * 9, 30), m.dedent('  a\\n   b\\n'), m.shorten('one two three', 8), m.indent('a\\n\\nb', '- '))\n",
    "difflib": "import difflib_ as m\nprint(list(m.unified_diff('one two three'.split(), 'one four three x'.split())), m.get_close_matches('appel', ['ape', 'apple', 'peach']), list(m.ndiff(['a b\\n', 'c\\n'], ['a x\\n', 'c\\n'])))\n",
    "statistics": "import statistics_ as m\nprint(m.mean([1, 2, 4]), m.median([3, 1, 2, 8]), m.stdev([1.5, 2.5, 4]), m.mode('aab'), m.quantiles(range(9)))\ntry:\n    m.mean([])\nexcept m.StatisticsError as e:\n    print(e)\n",
    "argparse": "import argparse_ as m\np = m.ArgumentParser(prog='x', description='d')\np.add_argument('--n', type=int, default=2, help='number')\np.add_argument('file', nargs='*')\ng = p.add_mutually_exclusive_group()\ng.add_argument('-a', action='store_true')\ng.add_argument('-b', action='count')\nprint(p.parse_args(['--n', '4', 'x', 'y', '-bb']))\nprint(p.format_help())\n",
    "shlex": "import shlex_ as m\nprint(m.split('a \"b c\" d\\\\ e # no', comments=True), m.quote(\"it's\"), m.join(['a b', 'c']))\ntry:\n    m.split('\"open')\nexcept ValueError as e:\n    print(e)\n",
    "configparser": "import configparser_ as m\nc = m.ConfigParser()\nc.read_string('[a]\\nx = 1\\ny = %(x)s2\\n[b]\\nz: yes\\n; note\\n')\nprint(c['a']['y'], c.getboolean('b', 'z'), c.get('b', 'q', fallback=3), c.sections())\ntry:\n    c.read_string('nonsense')\nexcept m.Error as e:\n    print(type(e).__name__)\n",
    "csv": "import csv_ as m, io\nr = m.DictReader(io.StringIO('a,b\\n1,2\\n3\\n'))\nprint(list(r), m.Sniffer().sniff('a;b\\nc;d\\n').delimiter)\nw = m.DictWriter(io.StringIO(), ['a'])\nw.writeheader()\nw.writerow({'a': 1})\n",
    "fractions": "import fractions_ as m\nF = m.Fraction\nprint(F(3, 6), F('0.25') + 1, F(1, 3) ** 2, F(7, 2) // 1, F(1.5).limit_denominator(3), F(1, 2) < 1, hash(F(1, 2)))\n",
    "string": "import string_ as m\nprint(m.Template('$a and ${b} $$').substitute(a=1, b=2), m.capwords('one two'), m.Formatter().format('{0!r:>5} {x}', 'a', x=1))\n",
    "heapq": "import heapq_ as m\nh = [5, 1, 4]\nm.heapify(h)\nm.heappush(h, 2)\nprint(m.heappop(h), m.nlargest(2, h), m.nsmallest(1, h), list(m.merge([1, 4], [2, 3])))\n",
    "ast": "import ast_ as m\nprint(m.dump(m.parse('a = 1 if b else [c for c in d if c]')), m.literal_eval('{1: (2, \"x\")}'))\n",
    "pprint": "import pprint_ as m\nm.pprint({'a': list(range(40)), 'b': {'c': ('x' * 50, 'y' * 50)}, 's': {1, 2}})\n",
}
NEUTRAL = (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Try)
BODIES = ("body", "orelse", "finalbody")


class Counter(ast.NodeTransformer):
    def __init__(self):
        self.points = []
        self.starts = set()  # lines on which a statement begins

    def point(self, node):
        self.points.append(node.lineno)
        if isinstance(node, ast.stmt):
            self.starts.add(node.lineno)
        return ast.copy_location(ast.Call(ast.Name("zz_T", ast.Load()), [ast.Constant(len(self.points) - 1)], []), node)

    def side(self, node):
        mark = self.point(node)
        inner = self.visit(node)
        pair = ast.Tuple([mark, inner], ast.Load())
        return ast.copy_location(ast.Subscript(pair, ast.Constant(1), ast.Load()), node)

    def visit_IfExp(self, node):
        node.test = self.visit(node.test)
        node.body, node.orelse = self.side(node.body), self.side(node.orelse)
        return node

    def visit_BoolOp(self, node):
        node.values = [self.visit(node.values[0])] + [self.side(v) for v in node.values[1:]]
        return node

    def comprehension(self, node):
        node.generators = [self.visit(g) for g in node.generators]
        if isinstance(node, ast.DictComp):
            node.key = self.side(node.key)
            node.value = self.visit(node.value)
        else:
            node.elt = self.side(node.elt)
        return node

    visit_ListComp = visit_SetComp = visit_GeneratorExp = visit_DictComp = comprehension

    def visit_Lambda(self, node):
        node.args = self.visit(node.args)
        node.body = self.side(node.body)
        return node

    def suite(self, body):
        out = []
        for i, node in enumerate(body):
            doc = isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
            quiet = isinstance(node, NEUTRAL) or type(node).__name__ == "TryStar" or doc or (isinstance(node, ast.AnnAssign) and node.value is None)
            if not quiet:
                out.append(ast.copy_location(ast.Expr(self.point(node)), node))
            out.append(self.visit(node))
        return out

    def generic_visit(self, node):
        for name, value in ast.iter_fields(node):
            if name in BODIES and isinstance(value, list) and value and isinstance(value[0], ast.stmt):
                setattr(node, name, self.suite(value))
            elif isinstance(value, list):
                setattr(node, name, [self.visit(v) if isinstance(v, ast.AST) else v for v in value])
            elif isinstance(value, ast.AST) and not isinstance(node, (ast.arg, ast.AnnAssign)) or name in ("value", "target") and isinstance(value, ast.AST):
                setattr(node, name, self.visit(value))
        return node


def git(folder, *words):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", *words], cwd=folder, check=True, capture_output=True)


def check(name, show):
    path = importlib.util.find_spec(name).origin
    if path.endswith("__init__.py"):
        return None
    with open(path, encoding="utf-8") as src:
        text = src.read()
    folder = os.path.realpath(tempfile.mkdtemp(prefix="ranyet-truth-"))
    counted = os.path.realpath(tempfile.mkdtemp(prefix="ranyet-truth-"))
    try:
        files = {name + "_.py": text, "main.py": LIBRARIES[name]}
        for f, t in files.items():
            with open(os.path.join(folder, f), "w", encoding="utf-8", newline="\n") as out:
                out.write(t)
        counter = Counter()
        tree = ast.parse(text)
        tree.body = counter.suite(tree.body)
        # Behind `from __future__` lines, which must stay the first.
        at = max([i + 1 for i, n in enumerate(tree.body) if isinstance(n, ast.ImportFrom) and n.module == "__future__"] or [0])
        if at:
            tree.body[:at] = [n for n in tree.body[:at] if not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Call))]
        hits = os.path.join(counted, "hits.json")
        lead = "import atexit as zz_a, json as zz_j\nzz_S = set()\nzz_T = zz_S.add\nzz_a.register(lambda: zz_j.dump(sorted(zz_S), open(%r, 'w')))\n" % hits
        futures = [n for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "__future__"]
        tree.body = futures + ast.parse(lead).body + [n for n in tree.body if n not in futures]
        with open(os.path.join(counted, name + "_.py"), "w", encoding="utf-8") as out:
            out.write(ast.unparse(ast.fix_missing_locations(tree)))
        with open(os.path.join(counted, "main.py"), "w", encoding="utf-8") as out:
            out.write(LIBRARIES[name])
        plain = subprocess.run([sys.executable, "main.py"], cwd=counted, capture_output=True, text=True, encoding="utf-8")
        if plain.returncode:
            return "%s could not run: %s" % (name, plain.stderr[-600:])
        with open(hits) as src:
            reached = set(json.load(src))
        git(folder, "init", "-q")
        out = os.path.join(counted, "r.json")
        home = {"HOME": counted, "USERPROFILE": counted}  # these results are of no use to the person who runs this
        run = subprocess.run(["node", CLI, "--no-browser", "--json", out, "--html", os.path.join(counted, "r.html"), sys.executable, "main.py"], cwd=folder, env={**os.environ, **home}, capture_output=True, text=True, encoding="utf-8")
        if run.stdout != plain.stdout:
            return "%s printed something else under ranyet: %s" % (name, run.stderr[-600:])
        with open(out, encoding="utf-8") as src:
            report = json.load(src)
        file = next(f for f in report["files"] if f["path"] == name + "_.py")
        states = {r["n"]: "side unknown" if r.get("u") else r.get("s", "neutral") for h in file["hunks"] for r in h["rows"] if r["k"] == "add"}
        by_line = {}
        for i, line in enumerate(counter.points):
            by_line.setdefault(line, []).append(i in reached)
        same, wrong, unsure, rows = 0, [], [], text.split("\n")
        for line, points in sorted(by_line.items()):
            truth = "ran" if all(points) else "partial" if any(points) else "never"
            said = states.get(line)
            label = "%s:%d  said %s, truth %s  %s" % (name, line, said, truth, rows[line - 1].strip()[:110])
            # A line that continues a statement holds code without a counter, which may have run.
            if said == truth or (line not in counter.starts and said == "partial" and truth == "never"):
                same += 1
            elif said in ("unsure", "neutral", "side unknown"):
                unsure.append(label)
            else:
                wrong.append(label)
        print("%s%6d agree%6d wrong%6d unsure" % (name.ljust(20), same, len(wrong), len(unsure)))
        for label in wrong[:12]:
            print("     WRONG   " + label)
        for label in unsure[:12] if show else []:
            print("     UNSURE  " + label)
        return (same, len(wrong), len(unsure))
    finally:
        shutil.rmtree(folder, ignore_errors=True)
        shutil.rmtree(counted, ignore_errors=True)


def main():
    words = [w for w in sys.argv[1:] if not w.startswith("--")]
    results = []
    for name in words or LIBRARIES:
        made = check(name, "--show" in sys.argv)
        if isinstance(made, str):
            print(made)
            results.append((0, 1, 0))
        elif made:
            results.append(made)
    print("Python %s: %d lines agree, %d wrong, %d cannot tell" % ((sys.version.split()[0],) + tuple(sum(r[i] for r in results) for i in range(3))))
    sys.exit(1 if any(r[1] for r in results) else 0)


main()
