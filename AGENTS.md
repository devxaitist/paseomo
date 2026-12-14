# AGENTS.md

paseomo is a Paseo plugin that adds OmO Native (the `omo` CLI from oh-my-openagent) as a Paseo agent provider and shows OmO workflow runs on a board. This file is the rulebook for anyone, human or agent, who changes this repository.

## Language

- Write code, comments in config files, commit messages, pull requests, issues and repository documents in English.
- Keep sentences plain. Say who does what. Do not pad with words like "seamless", "robust" or "various".

## Commits and pull requests

- Use Conventional Commits: `type(scope): summary`, for example `feat(provider): open an OmO session from saved persistence`. Types: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `ci`, `build`.
- Write one subject line. Add a body only when the reason is not visible in the diff.
- Work on a branch and open a pull request for every change, including small ones. Merge with squash. The pull request title is the squash commit subject.
- Commit as the GitHub noreply address of the repository owner. Never commit secrets, tokens or credentials.

## Test data

- Write fixtures by hand. Never copy real OmO session files, task records, workflow runs or any company code or data into this repository, not even in tests.

## Plugin boundaries

- `index.server.ts` and `server/` run in the Paseo daemon. `index.client.tsx` and `client/` run in the Paseo app. `shared/` is compiled into both. Do not import across these boundaries; Paseo refuses to build such a plugin.
- Paseo supplies `@getpaseo/plugin`, React, React Native and zod at runtime. Keep them in `devDependencies`. Put other runtime libraries in `dependencies`.
- A Paseo that installs paseomo from Git runs `npm ci --omit=dev --ignore-scripts` (the `build` command in `paseo-plugin.json`), which fails when `package-lock.json` disagrees with `package.json`. After you change dependencies, update both lockfiles: `bun install` and `npm install --package-lock-only --ignore-scripts`.

## Function signatures

- A function's name and its input and output types should say what it does.
- Prefer small independent operations (parse, extract, convert) and compose them at the call site. Do not bundle a whole workflow into one function, and do not produce several unrelated results from one function only because they are used together.
- Name a function after its input and what it does to it, not after the situation that calls it.
- Use the same verb for the same kind of operation. `parse` turns input in a known format into a validated value. `extract` pulls a value out of data you already hold.
- Functions with the same responsibility share the same structure: how they are split, how they branch and how they are named.
- Pass network, database, file system and process clients in as parameters when a function has side effects.
- Return failures as `Result<T, E>` from `shared/result.ts`. Do not throw.
- Branch on error kinds and other unions with `ts-pattern`'s `match(...).exhaustive()`. Do not use `switch`.

## Parsing input

- Use parsers, not validators. A parser returns `Result<Parsed, ParseError>` and narrows the type to what it actually checked.
- Code after the parser takes the parsed value, never the raw input, and does not re-check what the parser guaranteed.

## Helpers and modules

- Do not create many small private helpers or pass-through functions.
- Export only what another module uses.
- Place code in the module that owns its responsibility, not in a shared module just because two places use it.
- Name modules after what they do.
- Put exported declarations at the top of a file and private ones below.
- Do not use dynamic `import()`.

## Comments

- Do not write comments, including doc comments. If code needs an explanation, change its names or signature instead.

## Tests

- Test every exported function. Do not export a function you will not test.
- Do not write a test unless you can name the real bug it would catch. Do not restate constants, count items, re-check what the type system or a library already guarantees, or repeat one branch with different data.
- Test inputs and outputs only, not which internal functions were called.
- Mock only what a function receives as a parameter.
- Prefer integration tests over unit tests.
- Name test files `*.test.ts`. Order a test file as imports, tests, then fixtures and helpers at the bottom.
- React Native components under `client/` have no unit tests, because bun cannot render them. Compute everything a component shows in a tested pure function (for example `toBoardView`) and check the component itself in a running Paseo.

## Verification

- Run `bun run ci` and make it pass before you finish a change.
- Check behavior against a real OmO and a Paseo daemon started in a temporary home (`paseo --home <tmp> start`), not the daemon you use for daily work. Remove temporary homes, OmO test sessions and other test leftovers when you are done.
- `bun run check:real-omo -- --model <provider/model>` does this for every feature in the README. It starts a Paseo daemon in a temporary home with this checkout as the plugin, and OmO with a temporary home that holds copies of `~/.omo/omo.jsonc` and `~/.omo/agent/models.json` only, so pick a model whose key is in `models.json`. The daemon runs with a temporary `HOME` too: paseomo starts OmO in the home folder when Paseo asks for the model list without a working folder, and OmO there would read `~/.omo/omo.jsonc` as project config and could rewrite it. The check fails when `~/.omo/omo.jsonc` or `~/.omo/agent/models.json` changed during the run. `--omo <path>` tests another `omo` binary, and `--keep-home` keeps the temporary home to read OmO's session files after a failure.
- Each scenario reports `passed`, `failed` or `unverified`. `unverified` means the model never called the tool the scenario needs, so the check proved nothing; run it again or try another model. Only a run where every scenario passed exits 0. When you add or change a feature in the README, add or change its scenario in `scripts/check-real-omo.ts`.
