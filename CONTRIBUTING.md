# Contributing

Thanks for looking. This repository is a small, strict codebase; a change lands when it is one concern, it has evidence, and every gate is green.

## Sign the CLA before we review

Every contributor signs the [Contributor License Agreement](CLA.md) once, before a pull request of theirs can be reviewed or merged. Comment on your pull request with exactly:

```
I have read the CLA Document and I hereby sign the CLA
```

The CLA Assistant workflow then records your signature and the check turns green; it never asks again. Signing is what lets the project keep one licence for every contribution, including the relicensing rights the project needs when it changes its licence — the [licence](LICENSE) is the Sustainable Use License, and the CLA is what makes future licence changes possible without hunting down every author.

## Run the gates

Use Bun 1.5.0 or newer and Node.js `^20.19.0 || >=22.12.0` for the development tools.

```sh
bun install --frozen-lockfile
(cd skills/dori-mode/scripts && bun install --frozen-lockfile)
bun run ci
```

Enable the pre-commit format gate once per clone with `git config core.hooksPath .githooks`.

`bun run ci` is the same chain CI runs:

- `check` — `bun run lint` and `bun fmt --no-script --check .`. Use `bun run fmt` to write formatting changes.
- `lint` — `bun lint --no-script` with type information for JS/TS, and the native JSON language for duplicate keys.
- `typecheck` — `tsc --noEmit` for the harness and for the skill's scripts.
- `knip` — no unused files, exports or dependencies.
- `lint:loc` — the 250-line limit for source and test files.
- `lint:ratchet` — Bun counts the three testing rules and their disable comments against the per-file baseline. A disable comment cannot hide a violation.
- `check:runners` — workflow runner and key policy.
- `test` — the harness suite.
- `test:skill` — the skill's script suite.

Bun reads `.oxlintrc.json` for JS/TS and `bunfig.toml` for formatting. The runner tests contain literal workflow expressions, and `src/runtime/herdr/exec.ts` exports `HerdrError` in both the type and value namespaces. Bun 1.5 reports that valid TypeScript pair as a redeclaration, so it remains a warning in that file. `tsc` checks declarations and switch fallthrough in both projects.

The unit suites need `bun` and `git`, run offline, and use recorded stand-ins for `herdr` and `gh`. `test/e2e.test.ts` starts a real `herdr` server and is skipped when `herdr` is not on `PATH`.

## A pull request

- One concern per pull request, with a title that says what changed and a body that says why.
- Evidence, not adjectives: the command you ran and what it printed, or the file and line you read. A claim you did not verify is written as unverified.
- Tests where behaviour changed; a test that cannot fail is not a test.
- Public surfaces — issues, pull requests, commits, review comments — are English.
- Do not edit another person's work to make your change pass; report it instead.

## Licence

The project is licensed under the [Sustainable Use License](LICENSE), with third-party components under their own licences. By contributing you agree your contribution is licensed under the same terms, as set out in the [CLA](CLA.md).
