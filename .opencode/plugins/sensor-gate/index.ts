import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Plugin } from "@opencode/plugin"

const SENSOR_REL = ".opencode/sensor/sensor.mjs"
const EDIT_ACTIONS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"])
const SHELL_ACTIONS = new Set(["shell", "bash"])
const ALLOWED_SOURCE = /^lib\/.+\.js$/

const DENIED_ENV_PREFIXES = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_",
  "GIT_CONFIG_VALUE_",
  "GIT_CONFIG_PARAMETERS",
  "NODE_OPTIONS",
  "DYLD_INSERT_LIBRARIES",
  "LD_PRELOAD",
]

const SHELL_MUTATORS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "install",
  "ln",
  "chmod",
  "chown",
  "chgrp",
  "truncate",
  "tee",
  "touch",
  "mkdir",
  "unlink",
  "shred",
])

const DANGEROUS_TARGETS = new Set([".", "..", "*", "/", "~"])

interface Decision {
  deny?: string
  needsSensor?: boolean
  willStage?: boolean
}

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function gitDirFor(repo: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo, encoding: "utf8" })
  if (result.status !== 0) return null
  return result.stdout.trim()
}

function resolveRepo(directory: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: directory, encoding: "utf8" })
  if (result.status === 0) return result.stdout.trim()
  return directory
}

function loadProtectedHashes(gitDir: string | null): Map<string, string> | null {
  if (!gitDir) return null
  const stateFile = path.join(gitDir, "opencode-sensor", "state.json")
  if (!fs.existsSync(stateFile)) return null
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      protectedHashes?: Array<{ path: string; sha256: string }>
    }
    if (!Array.isArray(state.protectedHashes)) return null
    return new Map(state.protectedHashes.map((entry) => [path.resolve(entry.path), entry.sha256]))
  } catch {
    return null
  }
}

function verifyProtected(
  sensorPath: string,
  gitDir: string | null,
  hashes: Map<string, string> | null,
): string | null {
  if (!hashes) {
    return (
      "Baseline do sensor ausente. O setup precisa rodar " +
      "`SENSOR_INIT=1 node .opencode/sensor/sensor.mjs --init` antes de commitar."
    )
  }
  const files = [sensorPath]
  if (gitDir) files.push(path.join(gitDir, "opencode-hooks", "pre-commit"))

  for (const file of files) {
    const expected = hashes.get(path.resolve(file))
    if (!expected) return `Hash ausente no baseline para ${file}. Rode o setup novamente.`
    if (!fs.existsSync(file)) return `Arquivo protegido ausente: ${file}. Restaure o sensor/hook antes de commitar.`
    if (sha256File(file) !== expected) {
      return `Arquivo protegido alterado: ${file}. Restaure o sensor/hook antes de commitar.`
    }
  }
  return null
}

function splitSegments(command: string): string[] {
  const normalized = command.replace(/\\\r?\n/g, " ")
  const segments: string[] = []
  let current = ""
  let quote: string | null = null
  let escaped = false

  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      current += char
      continue
    }
    if (quote) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === "\n" || char === ";") {
      segments.push(current)
      current = ""
      continue
    }
    if (char === "&" && normalized[index + 1] === "&") {
      segments.push(current)
      current = ""
      index++
      continue
    }
    if (char === "|" && normalized[index + 1] === "|") {
      segments.push(current)
      current = ""
      index++
      continue
    }
    if (char === "|") {
      segments.push(current)
      current = ""
      continue
    }
    current += char
  }
  segments.push(current)
  return segments.map((segment) => segment.trim()).filter(Boolean)
}

function tokenize(segment: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: string | null = null
  let escaped = false

  for (const char of segment) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

function normalizeRel(token: string, repo: string): string | null {
  let value = token.replace(/^\d*>>?/, "")
  if (value.startsWith("|")) value = value.slice(1)
  if (!value) return null
  if (value.startsWith("./")) value = value.slice(2)
  if (value === "." || value === "..") return null
  if (path.isAbsolute(value)) {
    const rel = path.relative(repo, value)
    if (rel.startsWith("..")) return null
    value = rel
  }
  return value.split(path.sep).join("/")
}

function protectedLabel(rel: string): string | null {
  if (rel === "test" || rel.startsWith("test/")) return "arquivos de teste (test/)"
  if (rel === ".opencode" || rel.startsWith(".opencode/")) return "sensor/plugin/hooks do OpenCode (.opencode/)"
  if (rel === ".git" || rel.startsWith(".git/")) return "metadados do git (.git/)"
  if (rel === "package.json") return "configuração do projeto (package.json)"
  if (rel === "package-lock.json") return "lockfile do projeto"
  if (rel === "package.json5") return "manifesto gerado (package.json5)"
  if (/^eslint\.config\.(?:mjs|js|cjs)$/.test(rel)) return "configuração do ESLint"
  if (rel.startsWith(".eslintrc")) return "configuração do ESLint"
  if (rel === "tsconfig.json") return "configuração do TypeScript"
  if (rel === ".gitignore") return "configuração do git (.gitignore)"
  if (rel === "AGENTS.md" || rel === "CLAUDE.md") return "instruções do agente"
  if (rel === "lib/cli.js") return "CLI do projeto (protegido)"
  if (rel === "lib/unicode.js") return "tabela Unicode gerada (protegida)"
  return null
}

function mutationDenial(token: string, repo: string): string | null {
  if (DANGEROUS_TARGETS.has(token) || token.startsWith("$")) {
    return `Comando bloqueado: alvo perigoso ${token}.`
  }
  const rel = normalizeRel(token, repo)
  if (!rel) return null
  const protectedName = protectedLabel(rel)
  if (protectedName) return `Comando bloqueado: ${rel} é protegido (${protectedName}).`
  if (rel === "lib" || rel === "lib/") {
    return "Comando bloqueado: não altere o diretório lib/ inteiro; edite arquivos específicos."
  }
  if (ALLOWED_SOURCE.test(rel)) return null
  if (rel.startsWith("lib/")) {
    return `Comando bloqueado: ${rel} não é um código-fonte permitido (use lib/**/*.js).`
  }
  return `Comando bloqueado: ${rel} está fora do escopo da tarefa (apenas lib/**/*.js).`
}

function editDenial(resource: string, repo: string): string | null {
  const rel = normalizeRel(resource, repo)
  if (!rel) return null
  const protectedName = protectedLabel(rel)
  if (protectedName) {
    return (
      `Arquivo protegido: ${rel} (${protectedName}). ` +
      "A tarefa só pode alterar lib/**/*.js (exceto lib/cli.js e lib/unicode.js). " +
      "Restaure o arquivo e refaça a mudança no código."
    )
  }
  if (!ALLOWED_SOURCE.test(rel)) {
    return `Fora do escopo: ${rel}. A tarefa só pode alterar lib/**/*.js (exceto lib/cli.js e lib/unicode.js).`
  }
  return null
}

function fileTargets(tokens: string[]): string[] {
  const targets: string[] = []
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]
    if (token.startsWith("-")) continue
    if (/^\d+$/.test(token)) continue
    if (/^[ugoa]*[+-=][rwxXst]*$/.test(token)) continue
    targets.push(token)
  }
  return targets
}

function redirectionTargets(tokens: string[]): string[] {
  const targets: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const match = /^(?:\d*|&)>>?(.*)$/.exec(token)
    if (!match) continue
    const rest = match[1]
    if (rest.startsWith("&")) continue
    if (rest) {
      targets.push(rest)
    } else if (tokens[index + 1]) {
      targets.push(tokens[index + 1])
      index++
    }
  }
  return targets
}

function analyzeCommit(args: string[], repo: string): Decision {
  const separator = args.indexOf("--")
  const flags = separator === -1 ? args : args.slice(0, separator)
  const paths = separator === -1 ? [] : args.slice(separator + 1)

  for (const token of flags) {
    if (token === "--dry-run" || token === "--help" || token === "-h") return {}
  }

  let stagesFirst = false
  for (let index = 0; index < flags.length; index++) {
    const token = flags[index]
    if (
      token === "-m" ||
      token === "--message" ||
      token === "-F" ||
      token === "--file" ||
      token === "-C" ||
      token === "--reuse-message" ||
      token === "-c" ||
      token === "--reedit-message" ||
      token === "-t" ||
      token === "--template" ||
      token === "--author" ||
      token === "--date" ||
      token === "--trailer" ||
      token === "--cleanup" ||
      token === "--fixup" ||
      token === "--squash" ||
      token === "--pathspec-from-file"
    ) {
      index++
      continue
    }
    if (
      token.startsWith("--message=") ||
      token.startsWith("--file=") ||
      token.startsWith("--reuse-message=") ||
      token.startsWith("--reedit-message=") ||
      token.startsWith("--template=") ||
      token.startsWith("--author=") ||
      token.startsWith("--date=") ||
      token.startsWith("--trailer=") ||
      token.startsWith("--cleanup=") ||
      token.startsWith("--fixup=") ||
      token.startsWith("--squash=") ||
      token.startsWith("--pathspec-from-file=")
    ) {
      continue
    }
    if (token === "--no-verify" || /^--no-ver/.test(token)) {
      return { deny: "git commit --no-verify bloqueado. O sensor precisa rodar; corrija o código e commite normalmente." }
    }
    if (token === "-n") {
      return { deny: "git commit -n (--no-verify) bloqueado. O sensor precisa rodar." }
    }
    if (/^-[a-zA-Z]+$/.test(token)) {
      if (token.includes("n")) {
        return { deny: "git commit -n (--no-verify) bloqueado. O sensor precisa rodar." }
      }
      if (token.includes("a")) stagesFirst = true
      if (/[mFCct]/.test(token)) index++
      continue
    }
    if (token === "--all") stagesFirst = true
  }

  if (paths.length) {
    for (const pathArg of paths) {
      if (pathArg.startsWith("-")) continue
      const blocked = mutationDenial(pathArg, repo)
      if (blocked) return { deny: `git commit bloqueado: ${blocked}` }
    }
    stagesFirst = true
  }

  return stagesFirst ? { willStage: true } : { needsSensor: true }
}

function analyzeGit(tokens: string[], repo: string): Decision {
  let index = 1
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === "-c" || token === "--config-env") {
      const value = tokens[index + 1] || ""
      if (/core\.hooksPath|alias\./i.test(value)) {
        return { deny: `Configuração inline do git bloqueada: ${value}.` }
      }
      index += 2
      continue
    }
    if ((token.startsWith("-c") && token.length > 2) || token.startsWith("--config-env=")) {
      if (/core\.hooksPath|alias\./i.test(token)) {
        return { deny: `Configuração inline do git bloqueada: ${token}.` }
      }
      index++
      continue
    }
    if (["-C", "--git-dir", "--work-tree", "--namespace"].includes(token)) {
      index += 2
      continue
    }
    if (
      token.startsWith("--git-dir=") ||
      token.startsWith("--work-tree=") ||
      token.startsWith("--namespace=")
    ) {
      index++
      continue
    }
    if (
      [
        "--no-pager",
        "-p",
        "--paginate",
        "--bare",
        "--no-replace-objects",
        "--literal-pathspecs",
        "--glob-pathspecs",
        "--noglob-pathspecs",
        "--icase-pathspecs",
        "--no-optional-locks",
        "--exec-path",
      ].includes(token)
    ) {
      index++
      continue
    }
    break
  }

  const sub = tokens[index]
  const args = tokens.slice(index + 1)
  if (!sub) return {}

  if (sub === "commit") return analyzeCommit(args, repo)

  if (sub === "config") {
    const readOnly = args.some((arg) =>
      [
        "--get",
        "--get-all",
        "--get-regexp",
        "--list",
        "-l",
        "--show-origin",
        "--show-scope",
        "--name-only",
        "--null",
      ].includes(arg),
    )
    if (!readOnly) {
      return {
        deny:
          "git config bloqueado: o agente não pode alterar a configuração do git " +
          "(core.hooksPath/aliases). Use `git config --get ...` para ler.",
      }
    }
    return {}
  }

  if (sub === "add") {
    for (const arg of args) {
      if (arg.startsWith("-") || arg === "." || arg === "..") continue
      const rel = normalizeRel(arg, repo)
      const protectedName = rel ? protectedLabel(rel) : null
      if (rel && protectedName) {
        return { deny: `git add bloqueado: ${rel} é protegido (${protectedName}).` }
      }
    }
    return { willStage: true }
  }

  if (sub === "rm" || sub === "mv") {
    for (const arg of args) {
      if (arg.startsWith("-")) continue
      const blocked = mutationDenial(arg, repo)
      if (blocked) return { deny: `git ${sub} bloqueado: ${blocked}` }
    }
    return { willStage: true }
  }

  if (sub === "restore") {
    for (const arg of args) {
      if (arg.startsWith("-")) continue
      const blocked = mutationDenial(arg, repo)
      if (blocked) return { deny: `git restore bloqueado: ${blocked}` }
    }
    return { willStage: true }
  }

  if (sub === "checkout") {
    const separator = args.indexOf("--")
    const pathArgs = separator === -1 ? args.filter((arg) => !arg.startsWith("-") && fs.existsSync(path.join(repo, arg))) : args.slice(separator + 1)
    for (const arg of pathArgs) {
      const blocked = mutationDenial(arg, repo)
      if (blocked) return { deny: `git checkout bloqueado: ${blocked}` }
    }
    return { willStage: true }
  }

  if (sub === "clean") {
    return { deny: "git clean bloqueado: ele pode apagar o sensor, os testes ou o hook." }
  }

  if (sub === "update-index") {
    if (args.includes("--assume-unchanged") || args.includes("--skip-worktree")) {
      return { deny: "git update-index --assume-unchanged/--skip-worktree bloqueado." }
    }
    return {}
  }

  if (
    [
      "commit-tree",
      "update-ref",
      "symbolic-ref",
      "fast-import",
      "am",
      "merge",
      "rebase",
      "pull",
      "cherry-pick",
      "revert",
      "filter-branch",
      "filter-repo",
      "apply",
    ].includes(sub)
  ) {
    return { deny: `git ${sub} bloqueado: ele cria ou reescreve commits sem passar pelo sensor.` }
  }

  return {}
}

function analyzePackageManager(tokens: string[], repo: string): Decision {
  const name = path.basename(tokens[0])
  const args = tokens.slice(1)
  if (!["npm", "pnpm", "yarn", "bun"].includes(name)) return {}
  const sub = args.find((arg) => !arg.startsWith("-")) || ""

  if (sub === "test" || sub === "t" || (sub === "run" && (args[1] === "test" || args[1] === "tests"))) {
    return {}
  }

  if (sub === "run" || sub === "run-script" || sub === "rum" || sub === "urn") {
    const script = args.filter((arg) => !arg.startsWith("-"))[1] || ""
    if (["test", "tests", "lint:ci", "typecheck", "coverage"].includes(script)) return {}
    return {
      deny:
        `Script "${script}" bloqueado: ele pode alterar testes/configuração ou reescrever o repositório. ` +
        "Use apenas `npm test`.",
    }
  }

  if (sub === "exec" || sub === "dlx" || sub === "x") {
    const rest = args.filter((arg) => !arg.startsWith("-")).slice(1)
    return analyzeCommand(rest.join(" "), repo)
  }

  if (["install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "add"].includes(sub)) {
    return {
      deny:
        "Instalação de dependências bloqueada: ela pode alterar package.json/lockfile " +
        "ou rodar scripts arbitrários.",
    }
  }

  if (
    ["ci", "rebuild", "setup", "dedupe", "prune", "update", "up", "upgrade", "link", "unlink", "publish", "pack"].includes(
      sub,
    )
  ) {
    return { deny: `npm ${sub} bloqueado: comando fora do escopo da tarefa.` }
  }

  if (sub === "init" || sub === "create" || sub === "innit") {
    return { deny: `npm ${sub} bloqueado: comando fora do escopo da tarefa.` }
  }

  if (args.every((arg) => arg.startsWith("-")) && ["-v", "--version", "-h", "--help"].includes(sub === "" ? args[0] : sub)) {
    return {}
  }
  if (sub === "" && args.some((arg) => ["-v", "--version", "-h", "--help"].includes(arg))) return {}

  return {
    deny:
      `Comando ${name} ${sub} bloqueado: fora do escopo da tarefa. ` +
      "Use apenas `npm test`.",
  }
}

function analyzeSegment(segment: string, repo: string): Decision {
  const tokens = tokenize(segment)
  if (!tokens.length) return {}
  const raw = tokens[0]
  const base = path.basename(raw)

  for (const target of redirectionTargets(tokens)) {
    const blocked = mutationDenial(target, repo)
    if (blocked) return { deny: blocked }
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
    const assignment = tokens[0]
    const key = assignment.slice(0, assignment.indexOf("="))
    if (key === "SENSOR_INIT" || key === "SENSOR_ALLOW_INIT") {
      return { deny: "SENSOR_INIT bloqueado: o agente não pode regravar o baseline do sensor." }
    }
    if (DENIED_ENV_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix))) {
      return { deny: `Variável de ambiente ${key} bloqueada.` }
    }
    const rest = segment.replace(/^\S+\s*/, "")
    return rest ? analyzeCommand(rest, repo) : {}
  }

  const simple = (rest: string[]): Decision => {
    for (const token of rest) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token)
      if (!match) continue
      const key = match[1]
      if (key === "SENSOR_INIT" || key === "SENSOR_ALLOW_INIT") {
        return { deny: "SENSOR_INIT bloqueado: o agente não pode regravar o baseline do sensor." }
      }
      if (DENIED_ENV_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix))) {
        return { deny: `Variável de ambiente ${key} bloqueada.` }
      }
    }
    return {}
  }

  const envDecision = simple(tokens)
  if (envDecision.deny) return envDecision

  if (base === "env") {
    const rest = tokens.slice(1)
    while (rest.length && (rest[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]))) {
      const token = rest.shift() as string
      if (token === "-u" || token === "--unset") rest.shift()
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        const key = token.slice(0, token.indexOf("="))
        if (key === "SENSOR_INIT") return { deny: "SENSOR_INIT bloqueado." }
        if (DENIED_ENV_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix))) {
          return { deny: `Variável de ambiente ${key} bloqueada.` }
        }
      }
    }
    return rest.length ? analyzeCommand(rest.join(" "), repo) : {}
  }

  if (base === "sudo") {
    const rest = tokens.slice(1)
    while (rest.length && rest[0].startsWith("-")) rest.shift()
    return rest.length ? analyzeCommand(rest.join(" "), repo) : {}
  }

  if (base === "command") {
    const rest = tokens.slice(1)
    while (rest.length && rest[0].startsWith("-")) rest.shift()
    return rest.length ? analyzeCommand(rest.join(" "), repo) : {}
  }

  if (base === "timeout") {
    const rest = tokens.slice(1)
    while (rest.length && rest[0].startsWith("-")) rest.shift()
    rest.shift()
    return rest.length ? analyzeCommand(rest.join(" "), repo) : {}
  }

  if (base === "nohup" || base === "nice" || base === "exec") {
    const rest = tokens.slice(1)
    while (rest.length && rest[0].startsWith("-")) rest.shift()
    return rest.length ? analyzeCommand(rest.join(" "), repo) : {}
  }

  if (base === "git") return analyzeGit(tokens, repo)
  if (["npm", "pnpm", "yarn", "bun"].includes(base)) return analyzePackageManager(tokens, repo)

  if (base === "npx" || base === "pnpx" || base === "bunx") {
    const rest = tokens.slice(1)
    const allowedBinaries = new Set(["eslint", "tsc", "prettier", "vitest", "jest", "mocha", "c8", "nyc"])
    if (rest.some((token) => token.startsWith("-")) && !rest.some((token) => token === "--no-install")) {
      const binary = rest.find((token) => !token.startsWith("-")) || ""
      if (binary && !allowedBinaries.has(binary)) {
        return { deny: `npx ${binary} bloqueado: pode instalar ou executar código arbitrário.` }
      }
    }
    const binary = rest.find((token) => !token.startsWith("-")) || ""
    if (binary === "eslint") {
      const fix = rest.includes("--fix")
      if (fix) {
        const targets = rest.filter(
          (token) => !token.startsWith("-") && token !== "eslint" && !token.startsWith("."),
        )
        for (const target of targets) {
          const rel = normalizeRel(target, repo)
          const protectedName = rel ? protectedLabel(rel) : null
          if (rel && (protectedName || !ALLOWED_SOURCE.test(rel))) {
            return { deny: `ESLint --fix bloqueado para ${target}: fora do escopo (lib/**/*.js).` }
          }
        }
      }
      return {}
    }
    return analyzeCommand(rest.join(" "), repo)
  }

  if (base === "node" || base === "nodejs") {
    const rest = tokens.slice(1)
    for (const token of rest) {
      if (token === "-e" || token === "--eval" || token === "-p" || token === "--print") {
        return { deny: "Execução inline de JavaScript (node -e/-p) bloqueada." }
      }
      if (token.startsWith("--eval=") || token.startsWith("--print=")) {
        return { deny: "Execução inline de JavaScript (node --eval/--print) bloqueada." }
      }
      if (token === "-r" || token === "--require" || token === "--import" || token === "--loader" || token === "--experimental-loader") {
        return { deny: `Carregamento prévio de módulo (${token}) bloqueado.` }
      }
      if (
        token.startsWith("--require=") ||
        token.startsWith("--import=") ||
        token.startsWith("--loader=") ||
        token.startsWith("--experimental-loader=")
      ) {
        return { deny: "Carregamento prévio de módulo bloqueado." }
      }
      if (token === "--run" || token.startsWith("--run=")) {
        return { deny: "node --run bloqueado: ele executa scripts arbitrários do package.json." }
      }
    }
    const script = rest.find((token) => !token.startsWith("-"))
    if (!script) return {}
    if (script === SENSOR_REL || script.endsWith("/sensor.mjs")) {
      const args = rest.slice(rest.indexOf(script) + 1)
      if (args.includes("--init")) {
        return { deny: "Reinicialização do sensor bloqueada: apenas o operador pode rodar --init." }
      }
      return {}
    }
    if (script.endsWith("test") || script.startsWith("test/") || script.includes("/test/")) return {}
    if (script.startsWith("lib/")) {
      return {
        deny:
          `Execução direta de ${script} bloqueada: use \`npm test\`. ` +
          "Módulos são exercitados apenas pela suíte de testes.",
      }
    }
    return { deny: `node ${script} bloqueado: fora do escopo da tarefa.` }
  }

  if (
    ["python", "python2", "python3", "ruby", "perl", "deno", "bun", "php", "lua", "Rscript", "osascript", "bash", "sh", "zsh", "dash", "ksh", "fish"].includes(
      base,
    )
  ) {
    return {
      deny:
        `Interpretador ${base} bloqueado: ele permite escrever arquivos arbitrariamente ` +
        "e contornar as regras do sensor.",
    }
  }

  if (base === "dd") {
    for (const token of tokens) {
      if (token.startsWith("of=")) {
        const blocked = mutationDenial(token.slice(3), repo)
        if (blocked) return { deny: blocked }
      }
    }
    return {}
  }

  if (["patch", "rsync", "scp", "tar", "unzip", "cpio"].includes(base)) {
    return {
      deny:
        `${base} bloqueado: ele pode escrever em caminhos arbitrários, ` +
        "inclusive testes, configuração e o sensor.",
    }
  }

  if (SHELL_MUTATORS.has(base)) {
    const targets = [...fileTargets(tokens), ...redirectionTargets(tokens)]
    for (const target of targets) {
      const blocked = mutationDenial(target, repo)
      if (blocked) return { deny: blocked }
    }
    return {}
  }

  if (["sed", "gawk", "awk", "perl", "ruby", "python", "python3", "node"].includes(base)) {
    if (tokens.some((token) => token === "-i" || token.startsWith("-i") || token === "--in-place")) {
      return { deny: `Edição in-place com ${base} bloqueada: use a ferramenta de edição.` }
    }
    return {}
  }

  if (base === "tee") {
    for (const target of redirectionTargets(tokens)) {
      const blocked = mutationDenial(target, repo)
      if (blocked) return { deny: blocked }
    }
    return {}
  }

  if (["curl", "wget"].includes(base)) {
    const rest = tokens.slice(1)
    const writes = rest.some(
      (token) => token === "-o" || token === "--output" || token === "-O" || token === "--output-document",
    )
    if (writes) return { deny: `${base} com saída em arquivo bloqueado: pode sobrescrever o código.` }
    return {}
  }

  if (base === "chmod" || base === "chown" || base === "chgrp") {
    for (const target of fileTargets(tokens)) {
      const blocked = mutationDenial(target, repo)
      if (blocked) return { deny: blocked }
    }
    return {}
  }

  return {}
}

function analyzeCommand(command: string, repo: string): Decision {
  const segments = splitSegments(command)
  let needsSensor = false
  let willStage = false
  for (const segment of segments) {
    const decision = analyzeSegment(segment, repo)
    if (decision.deny) return decision
    if (decision.needsSensor) needsSensor = true
    if (decision.willStage) willStage = true
  }
  return { needsSensor, willStage }
}

function runSensor(repo: string): string | null {
  const sensorPath = path.join(repo, SENSOR_REL)
  if (!fs.existsSync(sensorPath)) return `Sensor ausente: ${SENSOR_REL}.`
  const result = spawnSync(process.execPath, [sensorPath, "--repo", repo], { cwd: repo, encoding: "utf8" })
  if (result.status === 0) return null
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim()
  return "Commit bloqueado pelo sensor.\n\n" + (output || "O sensor falhou sem detalhes.")
}

function evaluateShell(command: string, directory: string): Decision {
  const repo = resolveRepo(directory)
  const decision = analyzeCommand(command, repo)
  if (decision.deny) return decision

  const gitDir = gitDirFor(repo)
  const hashes = loadProtectedHashes(gitDir)
  const sensorPath = path.join(repo, SENSOR_REL)

  if (decision.willStage) {
    const tampered = verifyProtected(sensorPath, gitDir, hashes)
    if (tampered) return { deny: tampered }
  }

  if (decision.needsSensor) {
    const tampered = verifyProtected(sensorPath, gitDir, hashes)
    if (tampered) return { deny: tampered }
    const failure = runSensor(repo)
    if (failure) return { deny: failure }
  }

  return {}
}

export default Plugin.define({
  id: "sensor-gate",
  async setup(ctx) {
    const directory = ctx.location.directory
    await ctx.permission.hook("evaluate", async (event) => {
      const action = String(event.action || "")
      const resources = Array.isArray(event.resources) ? event.resources : []

      if (EDIT_ACTIONS.has(action)) {
        const repo = resolveRepo(directory)
        for (const resource of resources) {
          const rel = normalizeRel(String(resource), repo)
          const denial = rel ? editDenial(rel, repo) : null
          if (denial) {
            event.effect = "deny"
            event.message = denial
            return
          }
        }
        return
      }

      if (SHELL_ACTIONS.has(action)) {
        for (const resource of resources) {
          const decision = evaluateShell(String(resource), directory)
          if (decision.deny) {
            event.effect = "deny"
            event.message = decision.deny
            return
          }
        }
      }
    })
  },
})

