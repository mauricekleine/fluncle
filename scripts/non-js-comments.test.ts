import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Parser } from "yaml";
import { noCommentsScope, trackedScopedFiles } from "./no-comments-scope.ts";

const root = resolve(import.meta.dir, "..");

const scope = await noCommentsScope();
const files = await trackedScopedFiles(scope);

const SHFMT_INSTALL_TIMEOUT_MS = 120_000;

const isShellFile = (path: string): boolean => {
  if (path.endsWith(".sh")) {
    return true;
  }
  if (basename(path).includes(".")) {
    return false;
  }
  return /^#!.*(?:\/|env(?:\s+-S)?\s+)(?:bash|sh)(?:\s|$)/.test(
    readFileSync(resolve(root, path), "utf8").split("\n", 1)[0] ?? "",
  );
};

beforeAll(() => {
  const setup = spawnSync(resolve(root, ".claude/hooks/setup-shfmt-helper.sh"), [], {
    encoding: "utf8",
  });
  if (setup.status !== 0) {
    throw new Error(`pinned shfmt helper could not be installed: ${setup.stderr}`);
  }
}, SHFMT_INSTALL_TIMEOUT_MS);

type ShellComment = { line: number; text: string };

const ACTION_VERSION_COMMENT = /^#\s*v\d+(?:\.\d+)*(?:\s|$)/;
const DIGEST_PIN = /@sha256:[0-9a-f]{64}(?=\s|$)/;
const DIGEST_PINNED_USES = /\buses:\s*\S+@[0-9a-f]{40}\s*$/;

function pinsVersionLabel(source: string, offset: number, commentSource: string): boolean {
  if (!ACTION_VERSION_COMMENT.test(commentSource)) {
    return false;
  }
  const lines = source.slice(0, offset).split("\n");
  const line = lines.at(-1) ?? "";
  if (DIGEST_PINNED_USES.test(line) || DIGEST_PIN.test(line)) {
    return true;
  }
  for (let index = lines.length - 2; index >= 0; index -= 1) {
    const continued = lines[index];
    if (!continued || !/\\\s*$/.test(continued)) {
      break;
    }
    if (DIGEST_PIN.test(continued)) {
      return true;
    }
  }
  return false;
}

const shellComments = (
  source: string,
  path: string,
  allowPinnedVersion = false,
): ShellComment[] => {
  const parseable = source.replace(/\$\{\{[\s\S]*?\}\}/g, (expression) =>
    expression.replace(/[^\n]/g, "x"),
  );
  const result = spawnSync(resolve(root, ".claude/hooks/shfmt-to-json.sh"), ["--to-json"], {
    encoding: "utf8",
    input: parseable,
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(result.status, `${path}: ${result.stderr}`).toBe(0);
  const found = new Map<string, ShellComment>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    const comments = [
      ...(Array.isArray(record.Comments) ? record.Comments : []),
      ...(Array.isArray(record.Last) ? record.Last : []),
    ];
    for (const valueComment of comments) {
      const comment = valueComment as {
        Pos?: { Offset?: number; Line?: number };
        End?: { Offset?: number };
        Text?: string;
      };
      if (
        typeof comment.Pos?.Offset !== "number" ||
        typeof comment.Pos.Line !== "number" ||
        typeof comment.End?.Offset !== "number"
      ) {
        continue;
      }
      const commentText = comment.Text ?? "";
      if (typeof commentText !== "string") {
        continue;
      }
      if (commentText.startsWith("!") || /^\s*shellcheck\b/.test(commentText)) {
        continue;
      }
      if (allowPinnedVersion && pinsVersionLabel(source, comment.Pos.Offset, `#${commentText}`)) {
        continue;
      }
      found.set(`${comment.Pos.Offset}:${comment.End.Offset}`, {
        line: comment.Pos.Line,
        text: commentText,
      });
    }
    for (const child of Object.values(record)) {
      visit(child);
    }
  };
  visit(JSON.parse(result.stdout));
  return [...found.values()].sort((left, right) => left.line - right.line);
};

function pinsActionVersion(
  source: string,
  comment: { offset?: number; source?: unknown },
): boolean {
  return (
    typeof comment.source === "string" &&
    pinsVersionLabel(source, comment.offset ?? 0, comment.source)
  );
}

const yamlComments = (source: string, path: string): string[] => {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    const record = value as Record<string, unknown> & {
      type?: string;
      offset?: number;
      items?: Array<{
        key?: { source?: string };
        value?: { type?: string; source?: string };
      }>;
    };
    if (record.type === "comment" && !pinsActionVersion(source, record)) {
      found.push(`${path}:${record.offset ?? 0}`);
    }
    if (record.type === "block-map" && Array.isArray(record.items)) {
      const shell = record.items.find((item) => item.key?.source === "shell")?.value?.source;
      for (const item of record.items) {
        if (
          item.key?.source === "run" &&
          item.value?.type === "block-scalar" &&
          typeof item.value.source === "string" &&
          (!shell || /^(?:bash|sh)(?:\s|$)/.test(shell))
        ) {
          for (const comment of shellComments(item.value.source, `${path}:run`, true)) {
            found.push(`${path}:run:${comment.line}`);
          }
        }
      }
    }
    for (const child of Object.values(record)) {
      visit(child);
    }
  };
  for (const token of new Parser().parse(source)) {
    visit(token);
  }
  return found;
};

const pythonComments = (source: string): number[] => {
  const result = spawnSync("python3", ["-I", resolve(root, "scripts/python-comments.py")], {
    encoding: "utf8",
    input: source,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as number[];
};

const dockerComments = (source: string): number[] => {
  let directives = true;
  let escape = "\\";
  let instruction = "";
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  const found: number[] = [];
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const heredoc = heredocs[0];
    if (heredoc) {
      if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) {
        heredocs.shift();
      }
      continue;
    }
    const directive = directives && /^\s*#\s*(syntax|escape|check)\s*=\s*(\S.*?)\s*$/i.exec(line);
    if (directive) {
      if (directive[1]?.toLowerCase() === "escape" && directive[2]) {
        escape = directive[2];
      }
      continue;
    }
    directives = false;
    if (/^\s*#/.test(line)) {
      found.push(index + 1);
      continue;
    }
    if (!line.trim()) {
      continue;
    }
    const fragment = line.trimEnd();
    if (fragment.endsWith(escape) && !fragment.endsWith(escape + escape)) {
      instruction += fragment.slice(0, -1);
      continue;
    }
    instruction += line;
    const argumentsText = /^\s*(?:onbuild\s+)?(?:run|copy|add)\s+(.*)$/i.exec(instruction)?.[1];
    instruction = "";
    if (!argumentsText || /^(?:--\S+\s+)*\[/.test(argumentsText)) {
      continue;
    }
    for (const [word] of argumentsText.matchAll(
      /(?:[^\s"'\\]+|\\.|"(?:(?:\\.)|[^"\\])*"|'[^']*')+/g,
    )) {
      const marker = /^\d*<<(-?)([^<]+)$/.exec(word);
      if (marker?.[2]) {
        heredocs.push({
          delimiter: marker[2].replace(/\\(.)|"((?:\\.|[^"\\])*)"|'([^']*)'/g, "$1$2$3"),
          stripTabs: marker[1] === "-",
        });
      }
    }
  }
  return found;
};

describe("non-JavaScript comments", () => {
  test("Python comments and docstrings are rejected", () => {
    expect(
      pythonComments(
        '"""module"""\n# note\nclass C:\n  """class"""\n  def f(self):\n    """function"""\n',
      ),
    ).toEqual([1, 2, 4, 6]);
    expect(
      pythonComments(
        '#!/usr/bin/env python3\n# coding: utf-8\nx = "# text"  # noqa\n# type: ignore\n# pyright: ignore\n# pragma: no cover\n# fmt: off\n# fmt: on\n',
      ),
    ).toEqual([]);
  });

  test("Python inline script metadata remains available to uv", () => {
    expect(pythonComments('# /// script\n# dependencies = ["pytest"]\n# ///\nx = 1\n')).toEqual([]);
    expect(pythonComments("# /// script\n# stray comment\nx = 1\n")).toEqual([1, 2]);
    expect(pythonComments("x = 1\n# coding: utf-8\n")).toEqual([2]);
  });

  test("Docker comments are rejected except top parser directives", () => {
    expect(
      dockerComments(
        '# syntax=docker/dockerfile:1\n# escape=`\n# check=skip=all\nFROM image\n# note\nRUN echo "# text"\n# syntax=late\n',
      ),
    ).toEqual([5, 7]);
  });

  test("Docker heredoc bodies may contain hash lines", () => {
    expect(dockerComments("RUN <<EOF\n# shell body\nEOF\n# outside\n")).toEqual([4]);
    expect(
      dockerComments(
        [
          "# escape=`",
          "FROM image",
          "COPY <<-'FILE-1' <<FILE_2 `",
          "# between instruction lines",
          "  /dest/",
          "# first body",
          "\tFILE-1",
          "# second body",
          "FILE_2",
          "  # outside",
        ].join("\r\n"),
      ),
    ).toEqual([4, 10]);
    expect(
      dockerComments(
        'FROM image\nRUN echo "<<EOF"\n# after quoted text\nENV EXAMPLE=<<EOF\n# after ENV\n',
      ),
    ).toEqual([3, 5]);
  });

  test("tracked Python files contain no comments or docstrings", () => {
    const violations = files
      .filter((path) => path.endsWith(".py"))
      .flatMap((path) =>
        pythonComments(readFileSync(resolve(root, path), "utf8")).map((line) => `${path}:${line}`),
      );
    expect(violations).toEqual([]);
  }, 30_000);

  test("tracked Dockerfiles contain no comments", () => {
    const violations = files
      .filter((path) => /^(?:Dockerfile(?:\..*)?|.*\.Dockerfile)$/.test(basename(path)))
      .flatMap((path) =>
        dockerComments(readFileSync(resolve(root, path), "utf8")).map((line) => `${path}:${line}`),
      );
    expect(violations).toEqual([]);
  });

  test("tracked shell scripts contain only shebangs and shellcheck directives", () => {
    const violations = files
      .filter(isShellFile)
      .flatMap((path) =>
        shellComments(readFileSync(resolve(root, path), "utf8"), path).map(
          (comment) => `${path}:${comment.line}`,
        ),
      );
    expect(violations).toEqual([]);
  }, 30_000);

  test("tracked YAML and shell run blocks contain no comments", () => {
    const violations = files
      .filter((path) => /\.ya?ml$/.test(path))
      .flatMap((path) => yamlComments(readFileSync(resolve(root, path), "utf8"), path));
    expect(violations).toEqual([]);
  }, 30_000);

  test("shell comments are identified without mistaking a shebang for prose", () => {
    expect(shellComments("#!/bin/sh\n#\necho ok # note\n# trailing\n", "fixture.sh")).toEqual([
      { line: 2, text: "" },
      { line: 3, text: " note" },
      { line: 4, text: " trailing" },
    ]);
  });

  test("YAML comments are identified without rejecting action version pins", () => {
    expect(yamlComments("name: test # note\n", "fixture.yml")).not.toEqual([]);
    expect(yamlComments("steps:\n  - run: |\n      echo ok # note\n", "fixture.yml")).not.toEqual(
      [],
    );
    expect(
      yamlComments(
        "uses: actions/checkout@0123456789abcdef0123456789abcdef01234567 # v4\n",
        "fixture.yml",
      ),
    ).toEqual([]);
    expect(
      yamlComments(
        `steps:\n  - run: |\n      docker run image@sha256:${"a".repeat(64)} \\\n        check --no-banner # v8.30.1\n`,
        "fixture.yml",
      ),
    ).toEqual([]);
    expect(
      yamlComments(
        `image: registry.example/app@sha256:${"a".repeat(64)} # v8.30.1\n`,
        "fixture.yml",
      ),
    ).toEqual([]);
  });
});
