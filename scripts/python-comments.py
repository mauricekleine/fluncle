import ast
import io
import json
import re
import sys
import tokenize


def violations(source):
    found = []
    inline_metadata = False
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type != tokenize.COMMENT:
            continue
        text = token.string
        line = token.start[0]
        if token.start[1] == 0 and text == '# /// script':
            inline_metadata = True
            continue
        if inline_metadata and token.start[1] == 0:
            if text == '# ///':
                inline_metadata = False
            continue
        if line == 1 and text.startswith('#!'):
            continue
        if line <= 2 and re.match(r'^#.*?coding[:=]\s*[-\w.]+', text):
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
