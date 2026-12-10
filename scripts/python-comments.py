import ast
import io
import json
import re
import sys
import tokenize


def violations(source):
    found = []
    lines = source.split('\n')
    metadata_lines = set()
    for match in re.finditer(r'^# /// script\r?\n(?:#(?: .*)?\r?\n)*# ///(?:\r?$)', source, re.M):
        start = source.count('\n', 0, match.start()) + 1
        metadata_lines.update(range(start, start + match.group().count('\n') + 1))
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type != tokenize.COMMENT:
            continue
        text = token.string
        line = token.start[0]
        if line in metadata_lines:
            continue
        if token.start == (1, 0) and text.startswith('#!'):
            continue
        if (
            (line == 1 or (line == 2 and re.match(r'^[ \t\f]*(?:#|$)', lines[0])))
            and re.match(r'^[ \t\f]*#.*?coding[:=][ \t]*[-\w.]+', lines[line - 1])
        ):
            continue
        if re.match(r'^#\s*(?:noqa\b|type\s*:|pyright\s*:|pragma\s*:|fmt\s*:\s*(?:off|on)\b)', text, re.I):
            continue
        found.append(line)
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                found.append(first.lineno)
    return sorted(found)


json.dump(violations(sys.stdin.read()), sys.stdout)
