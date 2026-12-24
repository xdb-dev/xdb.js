# xdb.js Documentation

User-facing guides, API reference, and interactive live examples are published at [xdb.dev/docs/js/](https://xdb.dev/docs/js/) (maintained in `xdb/site/src/content/docs/js/`):

- **Guide** (`/docs/js/`): Install, `memory` and `idb` drivers, optimistic Zod collections, single/many/`*` graph edges, fluent live queries, React 19 hooks, `ModeKV` Datalog queries, and `xdb serve` / LittleWork daemon sync.
- **Live Playground** (`/docs/js/examples/`): Interactive browser playground running live `@xdb-dev/xdb`, `@xdb-dev/xdb/idb`, and `@xdb-dev/xdb/datalog` queries over an editable IMDb movie catalog and cast/influence graph.
- **API Reference** (`/docs/js/reference/`): Package exports, `createDB`, `createCollection`, `QueryBuilder`, `datalog` / `liveDatalog`, React hooks, `SyncAdapter`, and `xdb serve` HTTP/SSE endpoints.

Local architecture files in this repository:

- [xdb-js-design.html](xdb-js-design.html): Interactive end-state architecture specification.
