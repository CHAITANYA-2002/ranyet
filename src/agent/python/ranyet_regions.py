"""Reads {name: source} as JSON on stdin and prints the regions and line owners of each file, or null if it does not parse."""
import ast
import io
import json
import re
import sys
import tokenize

EXITS = (ast.Return, ast.Raise, ast.Break, ast.Continue)
NEUTRAL = (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
TRY = tuple(t for t in (getattr(ast, "Try", None), getattr(ast, "TryStar", None)) if t)
WIDE = 10 ** 6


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
    regions = []

    def add(kind, first, last, parent, **more):
        region = {"id": len(regions), "kind": kind, "type": "", "guard": "", "start": {"line": first, "col": 0}, "end": {"line": last, "col": WIDE}, "parent": parent}
        region.update(more)
        regions.append(region)
        return region["id"]

    def inline(node, parent, name=None):
        """A body on the line of its header. Python reports lines only, so it needs proof of its own."""
        more = {"code": name} if name else {}
        add("inline", node.lineno, node.end_lineno, parent, start={"line": node.lineno, "col": max(1, node.col_offset)}, end={"line": node.end_lineno, "col": max(2, node.end_col_offset)}, **more)

    def lambdas(node, parent):
        for item in ast.walk(node):
            if isinstance(item, ast.Lambda):
                inline(item.body, parent, "<lambda>")
                regions[-1]["start"]["line"], regions[-1]["codeLine"] = item.body.lineno, item.lineno

    def body(statements, parent, documented=False):
        before = None
        for i, node in enumerate(statements):
            doc = documented and i == 0 and isinstance(node, ast.Expr) and isinstance(getattr(node.value, "value", None), str)
            made = visit(node, parent, doc)
            if made is None:
                continue
            if before is not None:
                regions[before]["next"] = made
            before = made

    def visit(node, parent, doc=False):
        first, last = node.lineno, node.end_lineno
        if doc or isinstance(node, NEUTRAL) or (isinstance(node, ast.AnnAssign) and node.value is None):
            add("none", first, last, parent)
            return None
        if isinstance(node, FUNCTIONS) or isinstance(node, ast.ClassDef):
            start = min([first] + [d.lineno for d in node.decorator_list])
            header = add("none", start, max(first, node.body[0].lineno - 1), parent)
            if node.body[0].lineno == first:
                if isinstance(node, FUNCTIONS):
                    inline(node.body[0], None, node.name)
                    regions[-1]["codeLine"] = start
                body([s for s in node.body if s.lineno > first], header)
            else:
                body(node.body, header, documented=True)
            regions[header]["hoisted"] = True
            return None
        if isinstance(node, TRY):
            for part in (node.body, *[h.body for h in node.handlers], node.orelse, node.finalbody):
                body(part, parent)
            return None
        parts = getattr(node, "body", None)
        cases = getattr(node, "cases", None)
        if isinstance(parts, list) or cases:
            opening = parts[0].lineno if parts else cases[0].pattern.lineno
            header = add("statement", first, max(first, opening - 1), parent, head=max(first, opening - 1))
            for field in ("test", "iter", "subject", "items"):
                value = getattr(node, field, None)
                for item in value if isinstance(value, list) else [value] if value else []:
                    lambdas(item, header)
            for part in ([c.body for c in cases] if cases else [parts, getattr(node, "orelse", [])]):
                same = [s for s in part if s.lineno == first]
                if same:
                    inline(same[0], header)
                body([s for s in part if s.lineno > first], header)
            return header
        if regions and regions[-1]["end"]["line"] >= first and regions[-1]["kind"] == "statement":
            return None  # `a(); b()`: same line, same unit
        whole = {"whole": True} if last > first and is_literal(getattr(node, "value", None)) else {}
        made = add("statement", first, last, parent, **whole, **({"exits": True} if isinstance(node, EXITS) else {}))
        lambdas(node, made)
        return made

    body(tree.body, None, documented=True)
    # Two inline bodies with one name on one line cannot be told apart.
    names = [(r.get("code"), r.get("codeLine")) for r in regions]
    for r in regions:
        if r.get("code") and names.count((r["code"], r["codeLine"])) > 1:
            del r["code"]
    return {"regions": regions, "lines": owners(source, regions)}


def owners(source, regions):
    rows = source.split("\n")
    result = [set() for _ in rows]
    with_code = set()
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type in (tokenize.NAME, tokenize.NUMBER, tokenize.STRING) or token.type > tokenize.OP and re.search(r"\w", token.string) \
                and token.type not in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE):
            with_code.update(range(token.start[0], token.end[0] + 1))
    for region in regions:
        for line in range(region["start"]["line"], region["end"]["line"] + 1):
            if line not in with_code or line > len(rows) or not rows[line - 1].strip():
                continue
            if region["kind"] == "inline":
                result[line - 1].add(region["id"])
            else:
                result[line - 1] = {region["id"]} if region["kind"] != "none" else set()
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
