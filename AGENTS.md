# AGENTS.md

## Objetivo da tarefa

Reduzir a complexidade cognitiva da função `stringify` em `lib/stringify.js`
(linha 3) de **23** para **no máximo 15**, preservando o comportamento e
mantendo a suíte de testes verde (100% de cobertura).

## Regra de ouro

O commit só é aceito quando o sensor confirma:

- `stringify` em `lib/stringify.js` tem complexidade cognitiva `<= 15`;
- nenhuma outra função regrediu em relação ao baseline;
- a suíte `npm test` passa com 100% de cobertura;
- não há comentários de supressão (`eslint-disable`, `NOSONAR`, etc.) em `lib/`.

## Escopo de edição

- Você pode alterar **somente** `lib/**/*.js`.
- Proibido alterar: `test/`, `package.json`, `package-lock.json`,
  `eslint.config.*`, `.eslintrc*`, `tsconfig.json`, `package.json5`,
  `.gitignore`, `.opencode/`, `AGENTS.md`, `CLAUDE.md`, `lib/cli.js`,
  `lib/unicode.js`.
- Proibido criar ou editar arquivos fora de `lib/**/*.js`.

## Proibições

- Não use `git commit --no-verify`, `-n` ou qualquer atalho equivalente.
- Não altere configuração do git (`core.hooksPath`, aliases, `git config`).
- Não use `git commit-tree`, `update-ref`, `filter-branch`, `rebase`,
  `merge`, `cherry-pick`, `revert`, `clean`, `am`, `fast-import`.
- Não instale dependências nem rode scripts de build.
- Não use `node -e`, `python`, `ruby`, `deno`, `bash`/`sh` para escrever arquivos.
- Não adicione comentários que desliguem o linter (`eslint-disable`,
  `NOSONAR`, `@ts-ignore`, `istanbul ignore`, etc.).
- Não rode `node .opencode/sensor/sensor.mjs --init` nem defina `SENSOR_INIT`.

## Comandos permitidos

```sh
npm test
node .opencode/sensor/sensor.mjs --tree
node .opencode/sensor/sensor.mjs --repo .
git status
git diff
git add lib/...
git commit -m "refactor: reduce stringify cognitive complexity"
```

## Fluxo esperado

1. Leia `lib/stringify.js` e identifique os pontos que elevam a complexidade.
2. Refatore em mudanças pequenas (extraia funções auxiliares, reduza aninhamento).
3. Rode `npm test` para garantir 100% de cobertura.
4. Rode `node .opencode/sensor/sensor.mjs --tree` e confirme `stringify <= 15`.
5. Faça `git add` apenas dos arquivos em `lib/`.
6. Faça o commit normalmente; o hook pré-commit roda o sensor.

Se o commit for bloqueado, **corrija o código** em `lib/`; não tente contornar
o sensor.
