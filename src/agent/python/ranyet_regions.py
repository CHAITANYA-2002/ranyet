"""Reads {name: source} as JSON on stdin and prints the regions and line owners of each file, or null if it does not parse."""
import ast
import collections
import hashlib
import io
import json
import re
import sys
import tokenize

EXITS = (ast.Return, ast.Raise, ast.Break, ast.Continue, ast.Assert)
NEUTRAL = (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
TRY = tuple(t for t in (getattr(ast, "Try", None), getattr(ast, "TryStar", None)) if t)
WIDE = 10 ** 6


def leaves(node):
    """Whether what follows may no longer run after this statement."""
    if isinstance(node, EXITS):
        return True
    call = node.value if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) else None
    return call is not None and ast.dump(call.func) in ENDS


ENDS = {ast.dump(ast.parse(name, mode="eval").body) for name in ("exit", "quit", "sys.exit", "os._exit", "os.abort")}


def deeper(path, what, *nodes):
    """Fingerprint of everything around a region that decides whether it runs. Places and blanks play no part in it."""
    text = "\n".join([path, what] + [ast.dump(n) if isinstance(n, ast.AST) else repr(n) for n in nodes])
    return hashlib.md5(text.encode("utf-8", "surrogatepass")).hexdigest()[:12]


def end_of(node, other):
    """Last line of a part of a header, or the line of the header itself when it has no such part."""
    return getattr(node, "end_lineno", None) or other.lineno


def role(node, child, later=()):
    """What a part of an expression is for when it runs only sometimes, or None. ranyet_trace.py has the same rules."""
    if isinstance(node, ast.IfExp):
        return "then" if child is node.body else "else" if child is node.orelse else None
    if isinstance(node, ast.BoolOp):
        return type(node.op).__name__.lower() if child in node.values[1:] else None
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
        return "each" if child is node.elt else None
    if isinstance(node, ast.DictComp):
        return "each" if child in (node.key, node.value) else None
    if isinstance(node, ast.comprehension):
        return "filter" if child in node.ifs else "again" if child is node.iter and node in later else None
    # On the line of the `assert` or comparison itself, these would mark nearly every such line as half run.
    if isinstance(node, ast.Assert):
        return "message" if child is node.msg and child.lineno > node.lineno else None
    return "chain" if isinstance(node, ast.Compare) and child in node.comparators[1:] and child.lineno > node.lineno else None


def column(row, offset):
    """Python counts the bytes of a line, everybody else counts UTF-16 units."""
    return offset if row.isascii() else len(row.encode("utf-8")[:offset].decode("utf-8", "ignore").encode("utf-16-le")) // 2


def is_literal(node):
    """Only constants: nothing in it can fail or be skipped. Python folds these, so their lines report nothing."""
    if isinstance(node, (ast.List, ast.Tuple)):
        return all(is_literal(n) for n in node.elts)
    if isinstance(node, ast.Set):
        return all(isinstance(n, ast.Constant) for n in node.elts)
    if isinstance(node, ast.Dict):
        return all(isinstance(k, ast.Constant) for k in node.keys) and all(is_literal(v) for v in node.values)
    return isinstance(node, ast.Constant)


def analyze(source):
    tree = ast.parse(source)
    rows = source.split("\n")
    regions = []
    later = {g for n in ast.walk(tree) for g in getattr(n, "generators", [])[1:]}

    def add(kind, first, last, parent, path, **more):
        region = {"id": len(regions), "kind": kind, "type": "", "guard": "", "path": path, "start": {"line": first, "col": 0}, "end": {"line": last, "col": WIDE}, "parent": parent}
        region.update(more)
        regions.append(region)
        return region["id"]

    def place(node):
        """Column 0 stands for the line as a whole, so a part of it never begins there."""
        first, last = column(rows[node.lineno - 1], node.col_offset), column(rows[node.end_lineno - 1], node.end_col_offset)
        return {"start": {"line": node.lineno, "col": max(1, first)}, "end": {"line": node.end_lineno, "col": max(2, last)}}

    def inline(node, parent, path, name=None):
        """A body on the line of its header. Python reports lines only, so it needs proof of its own."""
        return add("inline", node.lineno, node.end_lineno, parent, path, **place(node), **({"code": name} if name else {"type": "body"}), **({"exits": True} if leaves(node) else {}))

    def sides(node, parent, path):
        """Parts of an expression that run only sometimes, and functions written inside of it."""
        if isinstance(node, ast.Call):
            # A callback runs when the call does what it did before.
            path = deeper(path, "call", node.func, *[a for a in node.args if isinstance(a, ast.Constant)])
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.Lambda):
                sides(child.args, parent, path)
                own = deeper(path, "lambda")
                made = inline(child.body, parent, own, "<lambda>")
                regions[made]["codeLine"] = child.lineno
                sides(child, made, own)
                continue
            if isinstance(node, ast.Lambda) and child is node.args:
                continue
            kind, own = role(node, child, later), path
            if isinstance(node, ast.keyword):
                own = deeper(path, "keyword", node.arg)
            if kind:
                why = [node.test] if isinstance(node, ast.IfExp) else node.values[:node.values.index(child)] if isinstance(node, ast.BoolOp) else getattr(node, "generators", None) or [n for n in ast.iter_child_nodes(node) if n is not child]
                own = deeper(path, kind, *why)
            sides(child, add("branch", child.lineno, child.end_lineno, parent, own, type=kind, soft=True, **place(child)) if kind else parent, own)

    def suite(statements, until, parent, path):
        """A body whose first statement can stand on the last line of its header, where Python tells nothing about it alone."""
        same = [s for s in statements if s.lineno <= until]
        if same:
            made = inline(same[0], parent, path)
            regions[made]["end"] = place(same[-1])["end"]
            for s in same:
                sides(s, made, path)
        body([s for s in statements if s.lineno > until], parent, path)

    def body(statements, parent, path, documented=False):
        before = None
        for i, node in enumerate(statements):
            doc = documented and i == 0 and isinstance(node, ast.Expr) and isinstance(getattr(node.value, "value", None), str)
            made = visit(node, parent, path, doc)
            if made is None:
                continue
            if before is not None:
                regions[before]["next"] = made
            before = made

    def visit(node, parent, path, doc=False):
        first, last = node.lineno, node.end_lineno
        if doc or isinstance(node, NEUTRAL) or (isinstance(node, ast.AnnAssign) and node.value is None):
            add("none", first, last, parent, path)
            return None
        if isinstance(node, FUNCTIONS) or isinstance(node, ast.ClassDef):
            start = min([first] + [d.lineno for d in node.decorator_list])
            header = add("none", start, max(first, node.body[0].lineno - 1), parent, path)
            path = deeper(path, type(node).__name__, node.name, *node.decorator_list)
            if node.body[0].lineno == first:
                if isinstance(node, FUNCTIONS):
                    made = inline(node.body[0], None, path, node.name)
                    regions[made]["codeLine"] = start
                    sides(node.body[0], made, path)
                body([s for s in node.body if s.lineno > first], header, path)
            else:
                body(node.body, header, path, documented=True)
            regions[header]["hoisted"] = True
            return None
        if isinstance(node, TRY):
            suite(node.body, node.lineno, parent, deeper(path, "try"))
            for handler in node.handlers:
                suite(handler.body, end_of(handler.type, handler), parent, deeper(path, "except", handler.type))
            body(node.orelse, parent, deeper(path, "no error"))
            body(node.finalbody, parent, deeper(path, "finally"))
            return None
        parts = getattr(node, "body", None)
        cases = getattr(node, "cases", None)
        if isinstance(parts, list) or cases:
            head = []
            for field in ("test", "target", "iter", "subject", "items"):
                value = getattr(node, field, None)
                head += value if isinstance(value, list) else [value] if value else []
            until = max([first] + [end_of(getattr(h, "optional_vars", None) or getattr(h, "context_expr", h), node) for h in head])
            bottom = max(first, until)
            header = add("statement", first, bottom, parent, path, head=bottom)
            sides(ast.Tuple(elts=head), header, path)
            what = type(node).__name__
            for c in cases or []:
                own = deeper(path, "case", *head, c.pattern, c.guard)
                if c.guard:
                    sides(ast.Tuple(elts=[c.guard]), header, own)
                suite(c.body, end_of(c.guard or c.pattern, c.pattern), header, own)
            if not cases:
                suite(parts, until, header, deeper(path, what, *head))
                body(getattr(node, "orelse", []), header, deeper(path, what + " else", *head))
            return header
        if regions and regions[-1]["end"]["line"] >= first and regions[-1]["kind"] == "statement":
            if leaves(node):
                regions[-1]["exits"] = True
            return None  # `a(); b()`: same line, same unit
        whole = {"whole": True} if last > first and is_literal(getattr(node, "value", None)) else {}
        # Python leaves an `assert` out when it is told to be quick.
        made = add("statement", first, last, parent, path, **({"type": "assert"} if isinstance(node, ast.Assert) else {}), **whole, **({"exits": True} if leaves(node) else {}))
        targets = getattr(node, "targets", None) or [getattr(node, "target", None)]
        sides(node, made, deeper(path, "set", *targets) if isinstance(node, (ast.Assign, ast.AnnAssign)) else path)
        return made

    body(tree.body, None, "", documented=True)
    # Two inline bodies with one name on one line cannot be told apart.
    names = collections.Counter((r.get("code"), r.get("codeLine")) for r in regions)
    for r in regions:
        if r.get("code") and names[r["code"], r["codeLine"]] > 1:
            del r["code"]
    return {"regions": regions, "lines": owners(source, rows, regions)}


def owners(source, rows, regions):
    result = [set() for _ in rows]
    with_code = set()
    words = [[] for _ in rows]  # per line: columns at which its words begin
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type in (tokenize.NAME, tokenize.NUMBER, tokenize.STRING) or token.type > tokenize.OP and re.search(r"\w", token.string) \
                and token.type not in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE):
            with_code.update(range(token.start[0], token.end[0] + 1))
            if token.string not in ("else", "and", "or"):
                for line in range(token.start[0], min(token.end[0], len(rows)) + 1):
                    words[line - 1].append(len(rows[line - 1][:token.start[1]].encode("utf-16-le")) // 2 if line == token.start[0] else 0)
    for region in regions:
        for line in range(region["start"]["line"], region["end"]["line"] + 1):
            if line not in with_code or line > len(rows) or not rows[line - 1].strip():
                continue
            if region["kind"] == "inline":
                result[line - 1].add(region["id"])
            elif region["kind"] != "branch":
                result[line - 1] = {region["id"]} if region["kind"] != "none" else set()
    parts = {}  # line -> branches and one-line bodies on it, outermost first
    for r in regions:
        if r["kind"] in ("branch", "inline"):
            for line in range(r["start"]["line"], min(r["end"]["line"], len(rows)) + 1):
                parts.setdefault(line, []).append(r)
    for line, here in parts.items():
        found = set()
        for col in words[line - 1]:
            around = [r["id"] for r in here if (r["start"]["line"], r["start"]["col"]) <= (line, col) < (r["end"]["line"], r["end"]["col"])]
            found.update(around[-1:] or [i for i in result[line - 1] if regions[i]["kind"] == "statement"])
        # Values such as `[]` hold no words, but they are still a side of a condition.
        found.update(r["id"] for r in here if r["kind"] == "branch" and r["start"]["line"] == line)
        if found:
            result[line - 1] = found
    return [sorted(r) for r in result]


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    answers = {}
    for name, source in json.load(sys.stdin).items():
        try:
            answers[name] = analyze(source)
        except (SyntaxError, ValueError, tokenize.TokenError, RecursionError):
            answers[name] = None
    print(json.dumps(answers))


if __name__ == "__main__":
    main()
