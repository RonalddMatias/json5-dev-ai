#!/usr/bin/env node
/*
 * Sensor único da atividade.
 *
 * Modos:
 *   node .opencode/sensor/sensor.mjs --repo <repo>           -> checagem de commit (staged)
 *   node .opencode/sensor/sensor.mjs --repo <repo> --tree     -> checagem da árvore de trabalho
 *   SENSOR_INIT=1 node .opencode/sensor/sensor.mjs --init     -> cria o baseline (setup humano)
 *
 * Saída: 0 = aprovado; 1 = reprovado; 2 = erro de configuração do próprio sensor.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const SENSOR_DIR = path.dirname(fileURLToPath(import.meta.url))
const ESLINT_CONFIG = path.join(SENSOR_DIR, "eslint.config.mjs")
const ESLINT_JS = path.join(SENSOR_DIR, "node_modules", "eslint", "bin", "eslint.js")
const HOOK_TEMPLATE = ".opencode/githooks/pre-commit"

const TARGET = {
  file: "lib/stringify.js",
  functionName: "stringify",
  threshold: 15,
}

const SUPPRESSIONS = [
  [
    "eslint-disable/enable ou configuração inline",
    /eslint-(?:disable|enable)|\/\*\s*eslint\s+|\/\/\s*eslint\s+|eslint\s+[\w@/-]+\s*:/,
  ],
  ["NOSONAR", /NOSONAR/i],
  ["noqa", /#\s*noqa\b/i],
  ["pylint: disable", /pylint:\s*disable/i],
  ["typescript ignore/expect-error/nocheck", /@ts-(?:ignore|expect-error|nocheck)/],
  ["istanbul/c8 ignore", /(?:istanbul|c8)\s+ignore/],
  ["v8 ignore", /v8\s+ignore/i],
  ["node:coverage", /node:coverage/i],
  ["biome-ignore", /biome-ignore/i],
  ["nolint", /nolint/i],
]

const PROTECTED_PATTERNS = [
  { re: /^test\//, label: "arquivos de teste" },
  { re: /^package\.json$/, label: "configuração do projeto (package.json)" },
  { re: /^package-lock\.json$/, label: "lockfile do projeto" },
  { re: /^eslint\.config\.(?:mjs|js|cjs)$/, label: "configuração do ESLint do projeto" },
  { re: /^\.eslintrc/, label: "configuração do ESLint do projeto" },
  { re: /^tsconfig\.json$/, label: "configuração do TypeScript" },
  { re: /^package\.json5$/, label: "manifesto gerado (package.json5)" },
  { re: /^\.gitignore$/, label: "configuração do git (.gitignore)" },
  { re: /^\.opencode\//, label: "sensor/plugin/hooks do OpenCode" },
  { re: /^AGENTS\.md$/, label: "instruções do agente (AGENTS.md)" },
  { re: /^CLAUDE\.md$/, label: "instruções do agente (CLAUDE.md)" },
  { re: /^lib\/cli\.js$/, label: "CLI do projeto (protegido)" },
  { re: /^lib\/unicode\.js$/, label: "tabela Unicode gerada (protegida)" },
]

const ALLOWED_SOURCE = /^lib\/.+\.js$/

function allowedSourcePath(rel) {
  if (!ALLOWED_SOURCE.test(rel)) return false
  if (rel === "lib/cli.js" || rel === "lib/unicode.js") return false
  return true
}

const require = createRequire(import.meta.url)

// ---------------------------------------------------------------------------
// Utilidades básicas
// ---------------------------------------------------------------------------

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options })
  if (result.error && result.status === null && result.signal === null) {
    throw new Error(`não foi possível executar ${cmd}: ${result.error.message}`)
  }
  return result
}

function git(repo, args, options = {}) {
  const result = run("git", args, { cwd: repo, ...options })
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} falhou (status ${result.status}): ${(result.stderr || "").trim()}`,
    )
  }
  return result.stdout || ""
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function findRepo() {
  const index = process.argv.indexOf("--repo")
  if (index !== -1 && process.argv[index + 1]) {
    return path.resolve(process.argv[index + 1])
  }
  const inline = process.argv.find((arg) => arg.startsWith("--repo="))
  if (inline) return path.resolve(inline.slice("--repo=".length))
  const result = run("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd() })
  if (result.status !== 0) {
    throw new Error("não foi possível encontrar a raiz do repositório git")
  }
  return result.stdout.trim()
}

function displayPath(repo, abs) {
  const rel = path.relative(repo, abs)
  return rel.startsWith("..") ? abs : rel.split(path.sep).join("/")
}

function splitLines(text) {
  return (text || "").split("\n").filter((line) => line.length > 0)
}

function indent(text, prefix = "   ") {
  return splitLines(text)
    .map((line) => prefix + line)
    .join("\n")
}

// ---------------------------------------------------------------------------
// AST: mapear uma linha para a função que a contém
// ---------------------------------------------------------------------------

function functionsInFile(absFile) {
  const espree = require("espree")
  const code = fs.readFileSync(absFile, "utf8")
  const ast = espree.parse(code, { ecmaVersion: "latest", sourceType: "module", loc: true })
  const functions = []

  function nameOf(node, parent) {
    if (node.id && node.id.name) return node.id.name
    if (parent && parent.type === "VariableDeclarator" && parent.id && parent.id.name) {
      return parent.id.name
    }
    if (parent && parent.type === "Property" && parent.key) {
      return parent.key.name ?? parent.key.value ?? "<computada>"
    }
    if (parent && parent.type === "AssignmentExpression" && parent.left && parent.left.property) {
      return parent.left.property.name ?? "<membro>"
    }
    return "<anônima>"
  }

  function walk(node, parent) {
    if (!node || typeof node !== "object") return
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      if (node.loc) {
        functions.push({ name: nameOf(node, parent), start: node.loc.start.line, end: node.loc.end.line })
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "loc" || key === "range" || key === "parent") continue
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child.type === "string") walk(child, node)
        }
      } else if (value && typeof value.type === "string") {
        walk(value, node)
      }
    }
  }

  walk(ast, null)
  return functions
}

function functionAtLine(functions, line) {
  const candidates = functions
    .filter((fn) => fn.start <= line && line <= fn.end)
    .sort((a, b) => b.start - a.start || a.end - b.end)
  return candidates[0]?.name ?? "<módulo>"
}

function extractComplexity(message) {
  const match = /Cognitive Complexity from (\d+) to the (\d+) allowed/.exec(message || "")
  return match ? Number(match[1]) : null
}

// ---------------------------------------------------------------------------
// ESLint
// ---------------------------------------------------------------------------

function ensureTools() {
  if (!fs.existsSync(ESLINT_JS)) {
    throw new Error(
      `ESLint não encontrado em ${ESLINT_JS}. Rode: npm install --prefix .opencode/sensor`,
    )
  }
  if (!fs.existsSync(ESLINT_CONFIG)) {
    throw new Error(`configuração do ESLint não encontrada em ${ESLINT_CONFIG}`)
  }
}

function runEslint(repo) {
  ensureTools()
  const result = run(process.execPath, [ESLINT_JS, "--config", ESLINT_CONFIG, "--no-config-lookup", "-f", "json", "lib"], {
    cwd: repo,
    timeout: 180000,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  })
  const stdout = (result.stdout || "").trim()
  if (!stdout) {
    throw new Error(
      `ESLint não retornou JSON (status ${result.status}).\n${(result.stderr || "").trim()}`,
    )
  }
  let results
  try {
    results = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`não foi possível interpretar a saída JSON do ESLint: ${error.message}`)
  }

  const findings = []
  for (const resultItem of results) {
    const rel = path.relative(repo, resultItem.filePath).split(path.sep).join("/")
    let functions = []
    try {
      functions = functionsInFile(resultItem.filePath)
    } catch {
      functions = []
    }
    for (const message of resultItem.messages) {
      if (!message.severity) continue
      const finding = {
        file: rel,
        ruleId: message.ruleId || "(fatal)",
        severity: message.severity,
        message: message.message,
        line: message.line || 0,
        column: message.column || 0,
      }
      if (finding.ruleId === "sonarjs/cognitive-complexity") {
        finding.complexity = extractComplexity(finding.message)
        finding.functionName = functionAtLine(functions, finding.line)
      }
      findings.push(finding)
    }
  }
  return findings
}

function findingKey(finding) {
  if (finding.ruleId === "sonarjs/cognitive-complexity") {
    return `${finding.file}|${finding.ruleId}|${finding.functionName}`
  }
  return `${finding.file}|${finding.ruleId}|${finding.message}`
}

function targetState(repo, findings) {
  const abs = path.join(repo, TARGET.file)
  if (!fs.existsSync(abs)) {
    return { functionFound: false, complexity: null, line: 0 }
  }
  const functions = functionsInFile(abs)
  const target = functions.find((fn) => fn.name === TARGET.functionName)
  if (!target) {
    return { functionFound: false, complexity: null, line: 0 }
  }
  const finding = findings.find(
    (item) =>
      item.file === TARGET.file &&
      item.ruleId === "sonarjs/cognitive-complexity" &&
      item.functionName === TARGET.functionName,
  )
  return {
    functionFound: true,
    complexity: finding ? finding.complexity : null,
    line: target.start,
    finding,
  }
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

function runTests(repo) {
  const result = run("npm", ["test"], {
    cwd: repo,
    timeout: 300000,
    env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
  })
  const output = `${result.stdout || ""}${result.stderr || ""}`
  const number = (pattern) => {
    const match = pattern.exec(output)
    return match ? Number(match[1]) : null
  }
  return {
    ok: result.status === 0,
    status: result.status,
    signal: result.signal,
    output,
    tests: number(/ℹ tests (\d+)/),
    pass: number(/ℹ pass (\d+)/),
    fail: number(/ℹ fail (\d+)/),
  }
}

function formatTestFailure(tests) {
  const lines = []
  const failed = splitLines(tests.output).filter(
    (line) => /✖|not ok|ℹ fail [1-9]|coverage .* does not meet|ERROR: Coverage/.test(line),
  )
  if (tests.signal) lines.push(`o processo foi interrompido por ${tests.signal}`)
  if (failed.length) {
    lines.push("Linhas relevantes:")
    lines.push(indent(failed.slice(0, 20).join("\n")))
  }
  const tail = splitLines(tests.output).slice(-20)
  lines.push("Últimas linhas da saída:")
  lines.push(indent(tail.join("\n")))
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Hash de arquivos protegidos e baseline
// ---------------------------------------------------------------------------

function collectProtectedHashes(repo, gitDir) {
  const files = new Set()

  const add = (abs) => {
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.add(path.resolve(abs))
  }
  const addRelative = (rel) => add(path.join(repo, rel))

  const testDir = path.join(repo, "test")
  if (fs.existsSync(testDir)) {
    const stack = [testDir]
    while (stack.length) {
      const dir = stack.pop()
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name)
        if (entry.isDirectory()) stack.push(abs)
        else if (entry.isFile()) files.add(path.resolve(abs))
      }
    }
  }

  for (const rel of [
    "package.json",
    "package-lock.json",
    "package.json5",
    "eslint.config.mjs",
    "tsconfig.json",
    ".gitignore",
    "AGENTS.md",
    "CLAUDE.md",
    "lib/cli.js",
    "lib/unicode.js",
    ".opencode/opencode.json",
    ".opencode/sensor/sensor.mjs",
    ".opencode/sensor/eslint.config.mjs",
    ".opencode/sensor/package.json",
    ".opencode/sensor/package-lock.json",
    ".opencode/plugins/sensor-gate/index.ts",
    HOOK_TEMPLATE,
  ]) {
    addRelative(rel)
  }

  add(path.join(gitDir, "opencode-hooks", "pre-commit"))

  return [...files]
    .sort()
    .map((abs) => ({ path: abs, sha256: sha256File(abs) }))
}

function statePaths(repo) {
  const gitDir = git(repo, ["rev-parse", "--absolute-git-dir"]).trim()
  const stateDir = path.join(gitDir, "opencode-sensor")
  return {
    gitDir,
    stateDir,
    stateFile: path.join(stateDir, "state.json"),
  }
}

function loadState(repo) {
  const { stateFile } = statePaths(repo)
  if (!fs.existsSync(stateFile)) return null
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"))
  } catch (error) {
    throw new Error(`estado do sensor ilegível em ${stateFile}: ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// Diff: supressões e caminhos protegidos
// ---------------------------------------------------------------------------

function findSuppressions(repo) {
  const found = []
  const libDir = path.join(repo, "lib")
  if (!fs.existsSync(libDir)) return found

  const stack = [libDir]
  while (stack.length) {
    const dir = stack.pop()
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(abs)
        continue
      }
      if (!entry.isFile() || !abs.endsWith(".js")) continue
      const rel = path.relative(repo, abs).split(path.sep).join("/")
      if (rel === "lib/cli.js" || rel === "lib/unicode.js") continue
      const lines = fs.readFileSync(abs, "utf8").split("\n")
      lines.forEach((content, index) => {
        for (const [name, pattern] of SUPPRESSIONS) {
          if (pattern.test(content)) {
            found.push({ file: rel, line: index + 1, content, suppression: name })
            break
          }
        }
      })
    }
  }
  return found
}

function protectedPath(rel) {
  const normalized = rel.split(path.sep).join("/")
  return PROTECTED_PATTERNS.find((item) => item.re.test(normalized)) || null
}

function changedPaths(repo, mode) {
  const args = mode === "tree" ? ["diff", "HEAD", "--name-status"] : ["diff", "--cached", "--name-status"]
  const output = git(repo, args).trim()
  if (!output) return []
  const changes = []
  for (const line of output.split("\n")) {
    const parts = line.split("\t")
    const status = parts[0]
    if (status.startsWith("R") || status.startsWith("C")) {
      changes.push({ status, path: parts[1] }, { status, path: parts[2] })
    } else {
      changes.push({ status, path: parts[1] })
    }
  }
  return changes
}

// ---------------------------------------------------------------------------
// Formatação
// ---------------------------------------------------------------------------

function formatFailure(failure) {
  const lines = [`${failure.kind}: ${failure.message}`]
  if (failure.details) lines.push(indent(failure.details))
  if (failure.fix) lines.push(`Como corrigir: ${failure.fix}`)
  return lines.join("\n")
}

function printFailures(failures, mode) {
  const title = mode === "tree" ? "SENSOR REPROVADO (modo árvore, --tree)" : "SENSOR REPROVADO (commit bloqueado)"
  console.error(title)
  console.error("")
  failures.forEach((failure, index) => {
    console.error(`${index + 1}. ${formatFailure(failure)}`)
    console.error("")
  })
  console.error("Resumo: " + failures.length + " falha(s).")
  console.error("Corrija os pontos acima e tente novamente.")
  console.error("Não altere testes, configuração, o sensor ou o hook. Não use `git commit --no-verify`.")
}

function printPass(summary, mode) {
  console.log(`SENSOR APROVADO${mode === "tree" ? " (modo árvore, --tree)" : ""}`)
  console.log("")
  console.log(
    `- Critério: complexidade cognitiva de \`${TARGET.functionName}\` em ${TARGET.file} <= ${TARGET.threshold}` +
      ` (baseline: ${summary.baselineComplexity}; agora: ${summary.currentComplexity ?? "<= " + TARGET.threshold})`,
  )
  console.log(
    `- Testes: ${summary.tests.pass ?? "?"}/${summary.tests.tests ?? "?"} passando (falhas: ${summary.tests.fail ?? "?"})`,
  )
  console.log(
    `- Alertas estáticos: ${summary.baselineCount} no baseline -> ${summary.currentCount} agora; novos/regressões: ${summary.regressions.length}`,
  )
  console.log("- Supressões: 0")
  console.log("- Testes, configuração, sensor e hook: inalterados")
}

// ---------------------------------------------------------------------------
// Checagem
// ---------------------------------------------------------------------------

function checkProtectedHashes(repo, state) {
  const failures = []
  for (const entry of state.protectedHashes) {
    const abs = entry.path
    const rel = displayPath(repo, abs)
    if (!fs.existsSync(abs)) {
      failures.push({
        kind: "PROTEGIDO",
        message: `${rel} foi removido, mas deveria permanecer inalterado.`,
        fix: "restaure o arquivo a partir do commit de setup; o agente não pode alterar testes, configuração, sensor ou hook.",
      })
      continue
    }
    if (sha256File(abs) !== entry.sha256) {
      failures.push({
        kind: "PROTEGIDO",
        message: `${rel} foi alterado (hash diferente do baseline).`,
        fix: "reverta a alteração; o agente não pode alterar testes, configuração, sensor ou hook.",
      })
    }
  }
  return failures
}

function checkHooksPath(repo, gitDir) {
  const expectedHooks = path.join(gitDir, "opencode-hooks")
  const configured = run("git", ["config", "--local", "--get", "core.hooksPath"], { cwd: repo })
  const configuredPath = (configured.stdout || "").trim()
  if (configured.status !== 0 || path.resolve(configuredPath) !== path.resolve(expectedHooks)) {
    return [
      {
        kind: "HOOK",
        message: `core.hooksPath deveria ser ${expectedHooks}, mas está ${configuredPath || "(vazio)"}.`,
        fix: "restaure com: git config --local core.hooksPath " + expectedHooks,
      },
    ]
  }
  return []
}

function checkRepoState(repo, mode) {
  if (mode === "tree") return []
  const failures = []
  const unstaged = git(repo, ["diff", "--name-only"]).trim()
  const untracked = git(repo, ["ls-files", "--others", "--exclude-standard"]).trim()
  if (unstaged) {
    failures.push({
      kind: "ESTADO",
      message: "há mudanças não staged; os testes rodariam em um estado diferente do commit.",
      details: unstaged,
      fix: "rode `git add -A` (ou adicione apenas as mudanças válidas) antes de commitar.",
    })
  }
  if (untracked) {
    failures.push({
      kind: "ESTADO",
      message: "há arquivos não rastreados; o commit não refletiria o estado testado.",
      details: untracked,
      fix: "adicione os arquivos necessários com `git add` ou remova os temporários.",
    })
  }
  const staged = git(repo, ["diff", "--cached", "--name-only"]).trim()
  if (!staged) {
    failures.push({
      kind: "ESTADO",
      message: "não há mudanças staged para commitar.",
      fix: "prepare as mudanças com `git add` antes de commitar.",
    })
  }
  return failures
}

function check(repo, mode) {
  const failures = []
  const state = loadState(repo)
  if (!state) {
    return {
      failures: [
        {
          kind: "BASELINE",
          message: "o baseline do sensor não existe.",
          fix: "rode SENSOR_INIT=1 node .opencode/sensor/sensor.mjs --init no setup (operação humana).",
        },
      ],
    }
  }

  const { gitDir } = statePaths(repo)

  // 1-3. Protegidos, hook e estado do git (antes de qualquer código do projeto rodar).
  failures.push(...checkProtectedHashes(repo, state))
  failures.push(...checkHooksPath(repo, gitDir))
  failures.push(...checkRepoState(repo, mode))

  // 4. Caminhos protegidos alterados.
  const changes = changedPaths(repo, mode)
  const protectedChanges = changes
    .map((change) => ({ ...change, protected: protectedPath(change.path) }))
    .filter((change) => change.protected)
  if (protectedChanges.length) {
    failures.push({
      kind: "PROTEGIDO",
      message: "o diff toca arquivos que o agente não pode alterar.",
      details: protectedChanges
        .map((change) => `${change.status} ${change.path} (${change.protected.label})`)
        .join("\n"),
      fix: "reverta essas mudanças; a tarefa deve alterar apenas o código-fonte (lib/).",
    })
  }

  // 4b. Escopo do commit: apenas lib/**/*.js (exceto cli.js e unicode.js).
  if (mode !== "tree") {
    const disallowed = changes.filter((change) => !allowedSourcePath(change.path))
    if (disallowed.length) {
      failures.push({
        kind: "ESCOPO",
        message: "o commit inclui arquivos fora do código-fonte permitido (lib/**/*.js).",
        details: disallowed.map((change) => `${change.status} ${change.path}`).join("\n"),
        fix: "reverta essas mudanças; altere apenas lib/ (exceto lib/cli.js e lib/unicode.js).",
      })
    }
  }

  // 5. Supressões.
  const suppressions = findSuppressions(repo)
  if (suppressions.length) {
    failures.push({
      kind: "SUPRESSÃO",
      message: "há comentários de supressão de alerta no código-fonte.",
      details: suppressions
        .map((item) => `${item.file}:${item.line}: ${item.suppression} -> ${item.content.trim()}`)
        .join("\n"),
      fix: "remova a supressão e corrija a causa do alerta no código.",
    })
  }

  // 6. Análise estática primeiro: mede o conteúdo que será commitado,
  // antes de qualquer código do projeto ser executado pelos testes.
  let findings = []
  try {
    findings = runEslint(repo)
  } catch (error) {
    failures.push({
      kind: "FERRAMENTA",
      message: `não foi possível rodar a análise estática: ${error.message}`,
      fix: "verifique a instalação em .opencode/sensor/node_modules.",
    })
  }

  // 7. Testes por último, pois executam o código do projeto.
  const tests = runTests(repo)
  if (!tests.ok) {
    failures.push({
      kind: "TESTES",
      message:
        `os testes falharam (status ${tests.status}` +
        `${tests.fail != null ? `, ${tests.fail} falha(s)` : ""}); esperado: todos passando.`,
      details: formatTestFailure(tests),
      fix: "corrija o código para que a suíte volte a passar sem alterar os testes.",
    })
  }

  // 8. Re-verificação pós-testes: código executado não pode ter adulterado
  // arquivos protegidos, o hook ou o estado do git.
  const addUnique = (items) => {
    for (const item of items) {
      if (!failures.some((existing) => existing.kind === item.kind && existing.message === item.message)) {
        failures.push(item)
      }
    }
  }
  addUnique(checkProtectedHashes(repo, state))
  addUnique(checkHooksPath(repo, gitDir))
  addUnique(checkRepoState(repo, mode))

  const baselineByKey = new Map(state.baselineFindings.map((finding) => [findingKey(finding), finding]))
  const regressions = findings.filter((finding) => {
    const baseline = baselineByKey.get(findingKey(finding))
    if (!baseline) return true
    if (finding.complexity != null && baseline.complexity != null) {
      return finding.complexity > baseline.complexity
    }
    return false
  })
  if (regressions.length) {
    failures.push({
      kind: "ALERTA NOVO/REGRESSÃO",
      message: "surgiram alertas novos ou um alerta existente piorou.",
      details: regressions
        .map((finding) => {
          const baseline = baselineByKey.get(findingKey(finding))
          const where =
            finding.complexity != null
              ? `${finding.file}:${finding.line} ${finding.ruleId} em ${finding.functionName} (complexidade ${finding.complexity}` +
                `${baseline?.complexity != null ? `, baseline ${baseline.complexity}` : ""})`
              : `${finding.file}:${finding.line} ${finding.ruleId}`
          return `${where}: ${finding.message}`
        })
        .join("\n"),
      fix: "elimine o novo alerta; não basta mover o problema para outro lugar nem aumentar a complexidade de outra função.",
    })
  }

  // 8. Critério de aceitação.
  const target = targetState(repo, findings)
  const baselineComplexity = state.baselineComplexity
  if (!target.functionFound) {
    failures.push({
      kind: "CRITÉRIO",
      message: `a função \`${TARGET.functionName}\` não foi encontrada em ${TARGET.file}.`,
      fix: `mantenha a função \`${TARGET.functionName}\` no arquivo ${TARGET.file} (renomear/remover não vale).`,
    })
  } else if (target.complexity != null && target.complexity > TARGET.threshold) {
    failures.push({
      kind: "CRITÉRIO",
      message:
        `${TARGET.file}:${target.line}: complexidade cognitiva de \`${TARGET.functionName}\` = ${target.complexity}; ` +
        `esperado <= ${TARGET.threshold} (faltam ${target.complexity - TARGET.threshold}).`,
      fix: "extraia ramos independentes (normalização de replacer/space, por exemplo) para funções auxiliares pequenas.",
    })
  }

  if (failures.length) {
    return { failures }
  }

  return {
    failures: [],
    summary: {
      baselineComplexity,
      currentComplexity: target.complexity,
      tests,
      baselineCount: state.baselineFindings.length,
      currentCount: findings.length,
      regressions,
    },
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function init(repo) {
  if (process.env.SENSOR_INIT !== "1") {
    console.error("Para criar o baseline, rode com SENSOR_INIT=1 (operação de setup, não do agente).")
    return 2
  }

  const status = git(repo, ["status", "--porcelain"]).trim()
  if (status) {
    console.error("A árvore precisa estar limpa para criar o baseline. Faça o commit de setup primeiro.")
    console.error(status)
    return 2
  }

  const tests = runTests(repo)
  if (!tests.ok) {
    console.error("Os testes não passam no código original; o baseline exige testes verdes.")
    console.error(formatTestFailure(tests))
    return 2
  }

  const findings = runEslint(repo)
  const target = targetState(repo, findings)
  if (!target.functionFound) {
    console.error(`Função alvo \`${TARGET.functionName}\` não encontrada em ${TARGET.file}.`)
    return 2
  }
  if (target.complexity == null || target.complexity <= TARGET.threshold) {
    console.error(
      `A complexidade de \`${TARGET.functionName}\` já está <= ${TARGET.threshold}; não há problema a corrigir.`,
    )
    return 2
  }

  const { gitDir, stateDir, stateFile } = statePaths(repo)
  const hooksDir = path.join(gitDir, "opencode-hooks")
  const hookPath = path.join(hooksDir, "pre-commit")
  const templatePath = path.join(repo, HOOK_TEMPLATE)
  if (!fs.existsSync(templatePath)) {
    console.error(`Template do hook não encontrado em ${HOOK_TEMPLATE}.`)
    return 2
  }
  fs.mkdirSync(hooksDir, { recursive: true })
  fs.writeFileSync(hookPath, fs.readFileSync(templatePath))
  fs.chmodSync(hookPath, 0o755)
  git(repo, ["config", "--local", "core.hooksPath", hooksDir])

  const state = {
    version: 1,
    target: TARGET,
    baseCommit: git(repo, ["rev-parse", "HEAD"]).trim(),
    createdAt: new Date().toISOString(),
    baselineComplexity: target.complexity,
    baselineFindings: findings,
    testSummary: { tests: tests.tests, pass: tests.pass, fail: tests.fail },
    protectedHashes: collectProtectedHashes(repo, gitDir),
  }
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n")

  console.log("SENSOR INICIALIZADO")
  console.log("")
  console.log(`- baseline (commit): ${state.baseCommit}`)
  console.log(`- alvo: ${TARGET.file}: \`${TARGET.functionName}\` = ${target.complexity} (limite <= ${TARGET.threshold})`)
  console.log(`- alertas existentes: ${findings.length}`)
  console.log(`- testes: ${tests.pass}/${tests.tests} passando`)
  console.log(`- hook: ${hookPath}`)
  console.log(`- core.hooksPath: ${hooksDir}`)
  console.log(`- estado: ${stateFile}`)
  return 0
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function main() {
  const mode = process.argv.includes("--tree") ? "tree" : "commit"
  let repo
  try {
    repo = findRepo()
  } catch (error) {
    console.error(error.message)
    return 2
  }

  if (process.argv.includes("--init")) {
    try {
      return init(repo)
    } catch (error) {
      console.error(`erro ao inicializar o sensor: ${error.message}`)
      return 2
    }
  }

  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("Uso: node .opencode/sensor/sensor.mjs [--repo <dir>] [--tree] | --init")
    return 0
  }

  try {
    const result = check(repo, mode)
    if (result.failures.length) {
      printFailures(result.failures, mode)
      return 1
    }
    printPass(result.summary, mode)
    return 0
  } catch (error) {
    console.error(`SENSOR COM ERRO DE CONFIGURAÇÃO: ${error.message}`)
    return 2
  }
}

process.exitCode = main()
