import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const QUALITY_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(QUALITY_DIRECTORY, "../..");
const WATCH_PATHS = JSON.parse(
  readFileSync(join(QUALITY_DIRECTORY, "deploy-watch-paths.json"), "utf8"),
);

const FULL_FILES = new Set([
  ".gitignore",
  ".claude/settings.json",
  ".codex/hooks.json",
  ".husky/pre-commit",
  ".mcp.json",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  ".prettierignore",
  "bun.lock",
  "bunfig.toml",
  "opencode.json",
  "package.json",
  "skills-lock.json",
  "tsconfig.json",
  "turbo.json",
]);

const DOCUMENT_FILES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "DESIGN.md",
  "LICENSE",
  "LORE.md",
  "NOTICE",
  "PRODUCT.md",
  "README.md",
  "VOICE.md",
]);

const FULL_DIRECTORIES = [".superset/", "patches/", "tools/"];
const WORKTREE_SETUP_FILES = new Set([".config/wt.toml", ".worktreeinclude"]);
const WORKFLOW_DIRECTORIES = [".github/"];
const SCRIPT_DIRECTORIES = ["scripts/", ".husky/", ".claude/hooks/", ".codex/hooks/"];
const PYTHON_DIRECTORIES = [
  "packages/skills",
  ".agents/skills",
  "packages/live",
  "scripts/discovery",
];
const QUALITY_HARNESS_DIRECTORIES = ["scripts/quality/"];
const WEB_HERMES_MODULES = new Set(
  [
    "cron-freshness.ts",
    "cron-marker.ts",
    "daily-retry-state.ts",
    "database-admission-phase.ts",
    "fluncle-healthcheck.ts",
    "pipeline-watch-evaluate.ts",
  ].map((name) => `docs/agents/hermes/scripts/${name}`),
);
const SCRIPT_CONTRACT_DIRECTORIES = [
  "apps/cli",
  "apps/web",
  "packages/contracts",
  "packages/media",
  "packages/registry",
];
const HOST_AUTOMATION_DIRECTORIES = [
  "apps/sonar/deploy",
  "apps/ssh/deploy",
  "apps/ssh/watchdog",
  "docs/agents/hermes",
];
const DOCUMENT_CONTRACT_PACKAGES = new Map([
  ["docs/naming-conventions.md", "@fluncle/cli"],
  ["docs/surfaces-doctrine.md", "@fluncle/registry"],
]);

function normalizePath(path) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isWithin(path, directory) {
  const normalizedDirectory = directory.replace(/\/$/, "");
  return path === normalizedDirectory || path.startsWith(`${normalizedDirectory}/`);
}

export function readPackageGraph(root = DEFAULT_ROOT) {
  const packages = new Map();
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const workspaces = rootManifest.workspaces.packages ?? rootManifest.workspaces;
  const packagePaths = workspaces.flatMap((workspace) => {
    if (!workspace.endsWith("/*")) {
      return [workspace];
    }
    const directory = workspace.slice(0, -2);
    return readdirSync(join(root, directory), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${directory}/${entry.name}`);
  });

  for (const packagePath of packagePaths) {
    const manifestPath = join(root, packagePath, "package.json");
    if (!existsSync(manifestPath)) {
      continue;
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.name !== "string") {
      continue;
    }

    const dependencyNames = new Set();
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      for (const dependencyName of Object.keys(manifest[field] ?? {})) {
        dependencyNames.add(dependencyName);
      }
    }

    packages.set(manifest.name, {
      dependencies: dependencyNames,
      name: manifest.name,
      path: packagePath,
    });
  }

  return packages;
}

function impactedPackages(changedPackageNames, packages) {
  const impacted = new Set(changedPackageNames);
  let grew = true;

  while (grew) {
    grew = false;
    for (const candidate of packages.values()) {
      if (impacted.has(candidate.name)) {
        continue;
      }

      if ([...candidate.dependencies].some((dependency) => impacted.has(dependency))) {
        impacted.add(candidate.name);
        grew = true;
      }
    }
  }

  return impacted;
}

export function cloudflareExcludePatterns() {
  return [
    ...WATCH_PATHS.excludedDirectories.map((directory) => `${directory}/*`),
    ...WATCH_PATHS.excludedFiles,
  ];
}

export function triggersWorkerBuild(path) {
  const normalized = normalizePath(path);
  if (WATCH_PATHS.excludedFiles.includes(normalized)) {
    return false;
  }

  return !WATCH_PATHS.excludedDirectories.some((directory) => isWithin(normalized, directory));
}

export function cloudflareBypassesWatchPaths(changedFileCount, commitCount = 0) {
  return changedFileCount === 0 || changedFileCount >= 3_000 || commitCount >= 20;
}

function allTypeScriptPackages(packages) {
  return [...packages.keys()].filter((name) => name !== "@fluncle/dns" && name !== "@fluncle/ssh");
}

function packageForPath(path, packages) {
  return [...packages.values()].find((candidate) => isWithin(path, candidate.path));
}

function isGlobalConfiguration(path) {
  return FULL_FILES.has(path) || FULL_DIRECTORIES.some((directory) => path.startsWith(directory));
}

function isDocument(path) {
  return DOCUMENT_FILES.has(path) || path.startsWith("docs/") || path.startsWith(".impeccable/");
}

function isStandaloneScript(path) {
  return (
    SCRIPT_DIRECTORIES.some((directory) => path.startsWith(directory)) ||
    path.startsWith("docs/agents/hermes/scripts/") ||
    (path.startsWith("packages/skills/") &&
      (path.includes("/scripts/") || path.endsWith("/tsconfig.json"))) ||
    (path.startsWith(".agents/skills/") && path.includes("/scripts/"))
  );
}

function isHostAutomation(path) {
  return (
    !path.endsWith(".md") &&
    HOST_AUTOMATION_DIRECTORIES.some((directory) => isWithin(path, directory))
  );
}

function selectsScriptContracts(path) {
  return (
    isHostAutomation(path) ||
    SCRIPT_CONTRACT_DIRECTORIES.some((directory) => isWithin(path, directory))
  );
}

function selectsPythonTests(path) {
  return (
    (path.endsWith(".py") && PYTHON_DIRECTORIES.some((directory) => isWithin(path, directory))) ||
    isWithin(path, "packages/skills/fluncle-label-triage/scripts") ||
    isWithin(path, ".agents/skills/fluncle-label-triage/scripts")
  );
}

function classifyPath(
  path,
  { changedPackageNames, lanes, packages, reasons, release, unknownFiles },
) {
  let matched = false;
  let forceFull = false;

  if (isGlobalConfiguration(path)) {
    forceFull = true;
    reasons.add(`global configuration: ${path}`);
    matched = true;
  }

  if (QUALITY_HARNESS_DIRECTORIES.some((directory) => path.startsWith(directory))) {
    forceFull = true;
    reasons.add(`quality harness: ${path}`);
    matched = true;
  }

  if (WORKFLOW_DIRECTORIES.some((directory) => path.startsWith(directory))) {
    forceFull = true;
    lanes.workflows = true;
    reasons.add(`workflow topology: ${path}`);
    matched = true;
  }

  if (isDocument(path)) {
    lanes.docs = true;
    matched = true;
  }

  if (selectsPythonTests(path)) {
    lanes.python = true;
    matched = true;
  }

  if (isStandaloneScript(path)) {
    lanes.scripts = true;
    if (/\.(?:[cm]?tsx?|json)$/.test(path)) {
      changedPackageNames.add("@fluncle/tooling");
    }
    matched = true;
  }

  if (selectsScriptContracts(path)) {
    lanes.scripts = true;
  }

  if (WEB_HERMES_MODULES.has(path)) {
    changedPackageNames.add("@fluncle/web");
  }

  if (path === ".gitleaks.toml" || WORKTREE_SETUP_FILES.has(path)) {
    matched = true;
  }

  if (isWithin(path, "apps/ssh")) {
    lanes.goSsh = true;
    matched = true;
  }

  if (isWithin(path, "apps/dns")) {
    lanes.goDns = true;
    matched = true;
  }

  if (isWithin(path, "apps/sonar")) {
    lanes.sonar = true;
    release.sonar = true;
    matched = true;
  }

  if (isWithin(path, "apps/cli")) {
    release.cli =
      release.cli ||
      path === "apps/cli/package.json" ||
      (path.startsWith("apps/cli/src/") && !path.endsWith(".test.ts"));
  }

  if (path.startsWith("apps/web/drizzle/")) {
    lanes.migrations = true;
  }

  const packageMatch = packageForPath(path, packages);
  if (packageMatch) {
    if (packageMatch.name !== "@fluncle/dns" && packageMatch.name !== "@fluncle/ssh") {
      changedPackageNames.add(packageMatch.name);
    }
    matched = true;
  }

  if (path.startsWith("apps/") || path.startsWith("packages/")) {
    matched = matched || packageMatch !== undefined;
  }

  if (path.startsWith(".agents/") || path.startsWith(".claude/") || path.startsWith(".codex/")) {
    matched = true;
  }

  if (!matched) {
    unknownFiles.push(path);
    forceFull = true;
    reasons.add(`unknown path: ${path}`);
  }

  return forceFull;
}

export function classifyPaths(paths, options = {}) {
  const root = resolve(options.root ?? DEFAULT_ROOT);
  const packages = readPackageGraph(root);
  const changedFiles = [...new Set(paths.map(normalizePath).filter(Boolean))].sort(compareText);
  const changedPackageNames = new Set();
  const reasons = new Set();
  const unknownFiles = [];
  const lanes = {
    docs: false,
    e2e: false,
    goDns: false,
    goSsh: false,
    migrations: false,
    python: false,
    scripts: false,
    sonar: false,
    static: changedFiles.length > 0,
    workflows: false,
  };
  const release = { cli: false, sonar: false };
  let full = options.forceFull === true;

  if (full) {
    reasons.add(options.fullReason ?? "explicit full backstop");
  }

  for (const path of changedFiles) {
    if (/\.(?:ts|tsx|mts|cts)$/.test(path)) {
      changedPackageNames.add("@fluncle/tooling");
    }
    const forceFull = classifyPath(path, {
      changedPackageNames,
      lanes,
      packages,
      reasons,
      release,
      unknownFiles,
    });
    if (forceFull) {
      full = true;
    }
  }

  let selectedPackages = impactedPackages(changedPackageNames, packages);
  if (full) {
    selectedPackages = new Set(allTypeScriptPackages(packages));
    Object.assign(lanes, {
      e2e: true,
      goDns: true,
      goSsh: true,
      migrations: true,
      python: true,
      scripts: true,
      sonar: true,
      static: true,
      workflows: true,
    });
  }

  if (selectedPackages.has("@fluncle/web")) {
    lanes.e2e = true;
  }

  if (changedFiles.some(isHostAutomation)) {
    selectedPackages.add("@fluncle/web");
  }

  for (const path of changedFiles) {
    const packageName = DOCUMENT_CONTRACT_PACKAGES.get(path);
    if (packageName) {
      selectedPackages.add(packageName);
    }
  }

  if (changedFiles.length === 0 && !full && options.emptyChangeSet === "pass") {
    reasons.add("no changes against the comparison base");
  } else if (changedFiles.length === 0 && !full) {
    full = true;
    reasons.add("empty change set fails closed");
    selectedPackages = new Set(allTypeScriptPackages(packages));
    Object.assign(lanes, {
      e2e: true,
      goDns: true,
      goSsh: true,
      migrations: true,
      python: true,
      scripts: true,
      sonar: true,
      static: true,
      workflows: true,
    });
  }

  const deployBypass = cloudflareBypassesWatchPaths(changedFiles.length, options.commitCount);
  if (deployBypass && changedFiles.length >= 3_000) {
    reasons.add(`Cloudflare watch-path bypass: ${changedFiles.length} changed files`);
  }
  if (deployBypass && options.commitCount >= 20) {
    reasons.add(`Cloudflare watch-path bypass: ${options.commitCount} commits`);
  }
  const deploy = deployBypass || changedFiles.some(triggersWorkerBuild);
  const plan = {
    base: options.base ?? null,
    changedFiles,
    deploy,
    full,
    head: options.head ?? null,
    lanes,
    packages: [...selectedPackages].sort(compareText),
    reasons: [...reasons].sort(compareText),
    release,
    unknownFiles: unknownFiles.sort(compareText),
    version: 1,
  };

  return plan;
}

export function repositoryRoot() {
  return DEFAULT_ROOT;
}
