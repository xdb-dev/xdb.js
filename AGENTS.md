# xdb.js (`@xdb-dev/xdb`)

`@xdb-dev/xdb` is the TypeScript and browser edition of [XDB](https://github.com/xdb-dev/xdb). It implements the XDB v0.2 record, `strict`/`kv` schema, graph edge, JSON filter, batch, and `Watch` model with optimistic collections, fluent live joins, React 19 hooks, an opt-in `ModeKV` Datalog engine (`@xdb-dev/xdb/datalog`), and daemon sync adapters (`xdbDaemonAdapter`, `lwDaemonAdapter`).

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm test` | Run the Vitest suite |
| `pnpm typecheck` | Type-check the library with TypeScript |
| `pnpm build` | Compile ESM + `.d.ts` output to `dist/` |
| `pnpm check` | Run `typecheck`, `test`, and `build` |

Before you commit, run `pnpm check`.

TypeScript 7 rejects file arguments while `tsconfig.json` is active; pass `--ignoreConfig` when type-checking individual files.

## Code Rules

- Use `.js` extensions in every relative TypeScript import.
- Keep zero runtime dependencies (`zod` and `react` are optional peer integrations).
- Import `react` only inside `src/react/`, using `createElement` rather than JSX in `.ts` modules.
- Keep `src/datalog/` tree-shakeable (`"sideEffects": false` in `package.json`) so strict-only bundles include zero Datalog code.
- Keep URIs, value kinds, `strict` and `kv` schema rules, JSON filters (SQL three-valued logic + `icontains`), and error codes aligned 1:1 with Go `xdb`.

## Docs

- [docs/xdb-js-design.html](docs/xdb-js-design.html): Interactive architecture specification.
- Public guides, API reference, and the live IMDb playground live in the `xdb` site under `/docs/js/`.
