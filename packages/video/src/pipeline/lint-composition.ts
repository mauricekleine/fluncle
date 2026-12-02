import { readFileSync } from "node:fs";

const COORD_IDENT = "(?:p|q|uv|coord|coords|st|pos|position)(?:\\.[xyzwrgba]{1,4})?";

const TRANSLATION_LHS = new RegExp(
  `\\b(?:drift|travel|scroll|advance|glide|slide|pan|gust|flow)\\b\\s*(?:\\+=|-=|=)|\\b${COORD_IDENT}\\b\\s*(?:\\+=|-=)|(?:\\+=|-=)\\s*[a-zA-Z_]*[dD]ir\\b`,
);

const COORD_FEED = new RegExp(
  `\\b${COORD_IDENT}\\b\\s*(?:\\+=|-=|=)|\\b(?:drift|travel|scroll|advance|glide|slide|pan|gust|flow)\\b\\s*(?:\\+=|-=|=)|[a-zA-Z_]*[dD]ir\\b`,
);

const INLINE_SAMPLE_RE =
  /\b(?:fbm|fbm3|snoise|noise|noise3|vnoise|caustic|neuroWeb|voronoi|texture2D|texture)\s*\(([^;]*)\)/g;

const AUDIO_TOKEN =
  /\bu_audio[A-Za-z]+\b|\bu_bass(?:Fast)?\b|\bu_mid(?:Fast)?\b|\bu_treble(?:Fast)?\b|\bu_energy(?:Fast)?\b|\bu_beatPulse\b|\bu_onsetPulse\b|\bu_flux\b|\bu_sub\b|\bu_kickHit\b|\bu_snareHit\b|\bu_air\b|\bu_downbeatPulse\b|\b(?:swell|drop|hit|onset|bass|mid|treble|energy|flux|beat|sub|kickHit|snareHit|air)(?:Fast)?\b/g;

const AUDIO_EXPR =
  /\b(?:audioRx|reactivity)\b|\.\s*(?:swell|drop|hit|onset|bass|mid|treble|energy|flux|beat|sub|kickHit|snareHit|air|downbeatPulse)(?:Fast)?\b|\buse(?:Bass|Mid|Treble|Energy|Flux|Beat|Onset|AudioReactivity)\s*\(/;

const CLOCK_TOKENS = ["u_time", "sec", "u_progress", "u_rise", "u_open", "arc"];

const PHASE_CLOCK_TOKENS = ["u_time", "sec", "u_progress", "u_rise", "u_open", "arc"];

const MATERIAL_VAR_RE =
  /\b(?:warpAmp|amp|bright|brightness|exposure|glow|ignition|grain|chroma|dither|alpha|width|sharp|thick|density|scale|opacity|weight|gain|intensity|mix|fade|bloom|sat|hue|lum|luma|col|color|tint|rim|mask|pulse|level|strength|amount|radius)\b/i;

export type LintFinding = {
  line: number;
  text: string;
  reason: "no-constant-base" | "audio-exceeds-clock" | "audio-tainted-phase";
  audioTokens: string[];
  audioCoeff: number;
  clockCoeff: number;
};

type Statement = {
  line: number;
  text: string;
  raw: string;
};

type TaintInfo = {
  audioTokens: string[];
  audioCoeff: number;
  clockCoeff: number;
  line: number;
  raw: string;
  flagged: boolean;
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function coeffFor(text: string, token: string): number {
  const esc = escapeRegExp(token);
  let max = 0;
  let found = false;
  const after = new RegExp(`\\b${esc}\\b\\s*\\*\\s*([0-9]*\\.?[0-9]+)`, "g");
  const before = new RegExp(`([0-9]*\\.?[0-9]+)\\s*\\*\\s*\\b${esc}\\b`, "g");
  for (const m of text.matchAll(after)) {
    found = true;
    max = Math.max(max, Number(m[1]));
  }
  for (const m of text.matchAll(before)) {
    found = true;
    max = Math.max(max, Number(m[1]));
  }
  return found ? max : 1.0;
}

function clockCoeffIn(text: string, tokens: readonly string[] = CLOCK_TOKENS): number {
  let max = 0;
  let any = false;
  for (const tok of tokens) {
    if (new RegExp(`\\b${tok}\\b`).test(text)) {
      any = true;
      max = Math.max(max, coeffFor(text, tok));
    }
  }
  return any ? max : 0;
}

function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (match) => " ".repeat(match.length));
}

function collectAudioVars(cleanSource: string): Set<string> {
  const vars = new Set<string>();

  for (const m of cleanSource.matchAll(
    /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(use(?:AudioReactivity|Bass|Mid|Treble|Energy|Flux|Beat|Onset)\s*\(|audioRx\b|reactivity\b)/g,
  )) {
    for (const name of m[1].split(",")) {
      const id = name.split(":").pop()?.trim().replace(/\s.*$/, "");
      if (id && /^[A-Za-z_$][\w$]*$/.test(id)) {
        vars.add(id);
      }
    }
  }

  for (const m of cleanSource.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g)) {
    if (AUDIO_EXPR.test(m[2])) {
      vars.add(m[1]);
    }
  }
  return vars;
}

function exprIsAudio(expr: string, audioVars: Set<string>): boolean {
  if (AUDIO_EXPR.test(expr)) {
    return true;
  }
  AUDIO_TOKEN.lastIndex = 0;
  if (AUDIO_TOKEN.test(expr)) {
    return true;
  }
  for (const v of audioVars) {
    if (new RegExp(`\\b${escapeRegExp(v)}\\b`).test(expr)) {
      return true;
    }
  }
  return false;
}

function collectTaintedUniforms(cleanSource: string, audioVars: Set<string>): Set<string> {
  const tainted = new Set<string>();
  const re = /\buniforms\b\s*=?\s*\{\{?/g;
  for (let m = re.exec(cleanSource); m !== null; m = re.exec(cleanSource)) {
    const i = cleanSource.indexOf("{", m.index);
    if (i < 0) {
      continue;
    }
    let depth = 0;
    let end = -1;
    for (let j = i; j < cleanSource.length; j++) {
      const ch = cleanSource[j];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) {
      continue;
    }
    let body = cleanSource.slice(i + 1, end);

    const trimmed = body.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      body = trimmed.slice(1, -1);
    }

    const pairs: string[] = [];
    let d = 0;
    let start = 0;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k];
      if (ch === "(" || ch === "[" || ch === "{") {
        d += 1;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        d -= 1;
      } else if (ch === "," && d === 0) {
        pairs.push(body.slice(start, k));
        start = k + 1;
      }
    }
    pairs.push(body.slice(start));
    for (const pair of pairs) {
      const colon = pair.indexOf(":");
      if (colon < 0) {
        continue;
      }
      const key = pair
        .slice(0, colon)
        .trim()
        .replace(/^["']|["']$/g, "");
      const value = pair.slice(colon + 1);
      if (/^[A-Za-z_$][\w$]*$/.test(key) && exprIsAudio(value, audioVars)) {
        tainted.add(key);
      }
    }
  }
  return tainted;
}

function audioTokensIn(text: string, taintedUniforms: Set<string>): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(AUDIO_TOKEN)) {
    found.add(m[0]);
  }
  for (const name of taintedUniforms) {
    if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text)) {
      found.add(name);
    }
  }
  return [...found];
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function extractShaderSections(cleanSource: string): Array<{ startLine: number; text: string }> {
  const ticks: number[] = [];
  for (let i = 0; i < cleanSource.length; i++) {
    if (cleanSource[i] === "`" && cleanSource[i - 1] !== "\\") {
      ticks.push(i);
    }
  }
  const sections: Array<{ startLine: number; text: string }> = [];
  for (let i = 0; i + 1 < ticks.length; i += 2) {
    const inner = cleanSource.slice(ticks[i] + 1, ticks[i + 1]);
    if (/void\s+main\s*\(/.test(inner)) {
      sections.push({ startLine: lineNumberAt(cleanSource, ticks[i] + 1), text: inner });
    }
  }
  if (sections.length > 0) {
    return sections;
  }
  return [{ startLine: 1, text: cleanSource }];
}

function splitStatements(sectionText: string, baseLine: number): Statement[] {
  const statements: Statement[] = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i < sectionText.length; i++) {
    const ch = sectionText[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if ((ch === ";" || ch === "{" || ch === "}") && parenDepth === 0) {
      const raw = sectionText.slice(start, i + 1);
      const trimmed = raw.trim();
      if (trimmed.length > 0 && trimmed !== "{" && trimmed !== "}") {
        const leadingOffset = raw.search(/\S/);
        const offset = start + (leadingOffset >= 0 ? leadingOffset : 0);
        const line = baseLine + lineNumberAt(sectionText, offset) - 1;
        statements.push({
          line,
          raw: trimmed.replace(/\s+/g, " "),
          text: trimmed.replace(/\s+/g, " "),
        });
      }
      start = i + 1;
    }
  }
  const tail = sectionText.slice(start);
  const trimmedTail = tail.trim();
  if (trimmedTail.length > 0) {
    const leadingOffset = tail.search(/\S/);
    const offset = start + (leadingOffset >= 0 ? leadingOffset : 0);
    const line = baseLine + lineNumberAt(sectionText, offset) - 1;
    statements.push({
      line,
      raw: trimmedTail.replace(/\s+/g, " "),
      text: trimmedTail.replace(/\s+/g, " "),
    });
  }
  return statements;
}

function inspectStatementAudio(
  rhs: string,
  taintedUniforms: Set<string>,
  taintedLocals: Map<string, TaintInfo>,
): {
  audioTokens: string[];
  audioCoeff: number;
  inheritedClock: number;
  sourceLocal: TaintInfo | null;
} {
  const directTokens = audioTokensIn(rhs, taintedUniforms);
  const tokens = new Set<string>(directTokens);
  let audioCoeff = 0;
  for (const tok of directTokens) {
    audioCoeff = Math.max(audioCoeff, coeffFor(rhs, tok));
  }

  let inheritedClock = 0;
  let sourceLocal: TaintInfo | null = null;
  for (const [name, info] of taintedLocals) {
    if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(rhs)) {
      const scale = coeffFor(rhs, name);
      const effAudio = info.audioCoeff * scale;
      const effClock = info.clockCoeff * scale;
      for (const tok of info.audioTokens) {
        tokens.add(tok);
      }
      if (effAudio > audioCoeff) {
        audioCoeff = effAudio;
        sourceLocal = info;
      }
      inheritedClock = Math.max(inheritedClock, effClock);
    }
  }
  return { audioCoeff, audioTokens: [...tokens], inheritedClock, sourceLocal };
}

function hasInlineCoordAudio(
  stmtText: string,
  taintedUniforms: Set<string>,
  taintedLocals: Map<string, TaintInfo>,
): { audioTokens: string[]; audioCoeff: number; clockCoeff: number } | null {
  INLINE_SAMPLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_SAMPLE_RE.exec(stmtText)) !== null) {
    const argStr = match[1];
    const firstArg = argStr.split(",")[0] ?? "";
    const checkArg = /\b(?:texture2D|texture)\s*\(/.test(match[0])
      ? (argStr.split(",")[1] ?? "")
      : firstArg;
    if (!/[+-]/.test(checkArg)) {
      continue;
    }
    const inspected = inspectStatementAudio(checkArg, taintedUniforms, taintedLocals);
    if (inspected.audioTokens.length === 0) {
      continue;
    }
    const clockCoeff = Math.max(clockCoeffIn(checkArg, CLOCK_TOKENS), inspected.inheritedClock);
    if (clockCoeff === 0 || inspected.audioCoeff >= clockCoeff) {
      return {
        audioCoeff: inspected.audioCoeff,
        audioTokens: inspected.audioTokens,
        clockCoeff,
      };
    }
  }
  return null;
}

export function lintComposition(source: string): LintFinding[] {
  const findings: LintFinding[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (finding: LintFinding): void => {
    const key = `${finding.line}:${finding.reason}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push(finding);
    }
  };

  const clean = stripCommentsPreserveLines(source);
  const audioVars = collectAudioVars(clean);
  const taintedUniforms = collectTaintedUniforms(clean, audioVars);
  const sections = extractShaderSections(clean);

  const declRe =
    /(?:^|[\s>}])(?:const\s+)?(?:float|vec2|vec3|vec4)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+)/;
  const assignRe = /(?:^|[\s>}])([A-Za-z_$][\w$]*(?:\.[xyzwrgba]{1,4})?)\s*(\+=|-=|=)\s*([^;]+)/;

  for (const section of sections) {
    const statements = splitStatements(section.text, section.startLine);
    const taintedLocals = new Map<string, TaintInfo>();

    for (const stmt of statements) {
      const text = stmt.text;
      const isTranslation = TRANSLATION_LHS.test(text);
      const decl = declRe.exec(text);
      const assign = decl ? null : assignRe.exec(text);

      if (isTranslation) {
        const rhs = decl ? decl[2] : assign ? assign[3] : text;
        const inspected = inspectStatementAudio(rhs, taintedUniforms, taintedLocals);
        if (inspected.audioTokens.length > 0) {
          const clockCoeff = Math.max(clockCoeffIn(rhs, CLOCK_TOKENS), inspected.inheritedClock);
          if (clockCoeff === 0) {
            pushUnique({
              audioCoeff: inspected.audioCoeff,
              audioTokens: inspected.audioTokens,
              clockCoeff: 0,
              line: stmt.line,
              reason: inspected.sourceLocal ? "audio-tainted-phase" : "no-constant-base",
              text: stmt.raw,
            });
          } else if (inspected.audioCoeff >= clockCoeff) {
            pushUnique({
              audioCoeff: inspected.audioCoeff,
              audioTokens: inspected.audioTokens,
              clockCoeff,
              line: stmt.line,
              reason: inspected.sourceLocal ? "audio-tainted-phase" : "audio-exceeds-clock",
              text: stmt.raw,
            });
          }
        }
      } else if (COORD_FEED.test(text)) {
        const rhs = decl ? decl[2] : assign ? assign[3] : text;
        for (const [name, info] of taintedLocals) {
          if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(rhs)) {
            if (!info.flagged) {
              info.flagged = true;
              pushUnique({
                audioCoeff: info.audioCoeff,
                audioTokens: info.audioTokens,
                clockCoeff: info.clockCoeff,
                line: info.line,
                reason: "audio-tainted-phase",
                text: info.raw,
              });
            }
          }
        }
      }

      const inlineHit = hasInlineCoordAudio(text, taintedUniforms, taintedLocals);
      if (inlineHit) {
        pushUnique({
          audioCoeff: inlineHit.audioCoeff,
          audioTokens: inlineHit.audioTokens,
          clockCoeff: inlineHit.clockCoeff,
          line: stmt.line,
          reason: inlineHit.clockCoeff === 0 ? "no-constant-base" : "audio-exceeds-clock",
          text: stmt.raw,
        });
      }

      if (decl) {
        const name = decl[1];
        const rhs = decl[2];
        if (!MATERIAL_VAR_RE.test(name) && !isTranslation) {
          const inspected = inspectStatementAudio(rhs, taintedUniforms, taintedLocals);
          if (inspected.audioTokens.length > 0) {
            const clockCoeff = Math.max(
              clockCoeffIn(rhs, PHASE_CLOCK_TOKENS),
              inspected.inheritedClock,
            );
            if (clockCoeff === 0 || inspected.audioCoeff >= clockCoeff) {
              taintedLocals.set(name, {
                audioCoeff: inspected.audioCoeff,
                audioTokens: inspected.audioTokens,
                clockCoeff,
                flagged: false,
                line: stmt.line,
                raw: stmt.raw,
              });
            }
          }
        }
      }
    }
  }

  findings.sort((a, b) => a.line - b.line);
  return findings;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: lint-composition <composition.tsx> [--json]");
    process.exit(2);
  }
  const findings = lintComposition(readFileSync(file, "utf8"));
  if (asJson) {
    console.log(JSON.stringify({ findings, pass: findings.length === 0 }, null, 2));
  } else if (findings.length === 0) {
    console.log(
      "✓ motion lint: no audio on a global translation term (global drift stays a clock).",
    );
  } else {
    console.error(
      `✗ MOTION LINT — ${findings.length} translation term(s) bind audio over/without a constant clock (the whole-vehicle JUMP bug). Move the reactivity into in-place internal deformation; keep global drift an audio-free constant clock (doctrine 7 / INSIGHTS.md).`,
    );
    for (const f of findings) {
      console.error(
        `  L${f.line} [${f.reason}] audio ${f.audioTokens.join(",")} (coeff ${f.audioCoeff}) vs clock coeff ${f.clockCoeff}\n    ${f.text}`,
      );
    }
  }
  process.exit(findings.length === 0 ? 0 : 1);
}
