# @linxiraos/zeta-page-server

One loopback HTTP origin for plugin HTML panels, plus an in-process port broker
for independent stages and overlays. Plugins declare pages in `plugin.json`;
the server serves files from inside each plugin folder. There is no per-plugin
port, no directory listing, and no code execution.

## Run

From the repository root:

```sh
bun packages/page-server/src/cli.ts --plugins plugins --print-urls
```

The CLI binds `127.0.0.1:43110` by default. If that port is busy it walks
`43110-43199`, then asks the OS for an ephemeral port, and logs the actual
URL/port.

```text
--host <host>        Interface to bind (default 127.0.0.1)
--port <port>        Preferred port, 0 for ephemeral (default 43110)
--plugins <root>     Plugins directory (default: repository plugins/)
--token [token]      Protect pages with a bearer token; omit the value to generate one
--print-urls         Print one URL per mounted plugin page
```

`--token` gives every discovered page token auth. The token can be supplied as
`?token=...`, `x-zeta-page-token`, or the `zeta_page_token` cookie. A valid
query token sets an `HttpOnly; SameSite=Strict` cookie so subsequent asset
requests do not need the query string.

## Library

```ts
import { startPageServer, discoverPageMounts } from "@linxiraos/zeta-page-server";

const mounts = discoverPageMounts("plugins", { requireFiles: true });
const server = startPageServer({ host: "127.0.0.1", port: 43110, mounts });

console.log(server.urlFor("companion"));
await server.stop();
```

`PageServerHandle`:

- `host`, `port` — the bound address.
- `urlFor(pluginId, path?)` — stable URL; defaults to the mount entry and
  includes a token for token mounts. Unknown ids or unsafe paths throw.
- `mount(mount)` — add a mount or replace the same plugin id while running.
- `unmount(pluginId)` — remove a mount, returning whether it existed.
- `stop()` — stop the HTTP server and release the port lease.

`PageServerOptions` accepts `host`, `port`, `token`, initial `mounts`, and
`allowForeignHost` (default `false`). When bound to a loopback address, requests
must carry a loopback `Host` header; set `allowForeignHost: true` only if a
foreign hostname must reach the server anyway.

### Discovery

`discoverPanels(pluginsRoot)` scans `<pluginsRoot>/*/plugin.json` without
importing plugin code and returns every `ui.panels` entry with `kind: "html"`,
mapping panel id to entry and plugin root. Malformed manifests and unsafe entry
paths are skipped. Set `requireFiles: true` to also require the entry to exist.

`discoverPageMounts(pluginsRoot, options?)` groups those panels into one mount
per plugin. The first HTML panel is the mount entry, and the mount root is that
entry's own directory (for example `plugins/companion/pages/`), never the whole
plugin package. Other panels in the same directory remain reachable by relative
path; call `urlFor(pluginId, basename)` for them. `options.auth` sets the auth
mode for discovered mounts, and `options.explicit` (or a second array argument)
merges explicit mounts; an explicit plugin id replaces the discovered one.

### Port broker

```ts
import { PortBroker } from "@linxiraos/zeta-page-server";

const broker = new PortBroker(); // 43110-43199
const port = broker.acquire();
try {
  // bind a stage or overlay here
} finally {
  broker.release(port);
}
```

Leases are shared by every broker in the process, so independent consumers
never receive the same port. A bind probe verifies the OS can actually use a
candidate; exhausted ranges fall back to ephemeral ports. `releaseAll()` drops
all leases owned by one broker.

## Routes

| Route | Behavior |
| --- | --- |
| `GET /healthz` | `{ "ok": true }`, always unauthenticated |
| `GET /status` | Bound host/port and mount metadata; never includes tokens or roots |
| `GET /plugins/<id>/<path>` | Static file inside that mount's page root |
| `GET /plugins/<id>` | That mount's entry page |

`HEAD` is supported for all read routes. Other methods return `405` with an
`Allow` header, unknown routes and missing files return `404`, and foreign
`Host` headers, auth, or path escape failures return `403`. `OPTIONS` answers
`204` but deliberately emits no CORS allow headers. Range requests are not
implemented; responses stream the whole file.

## Security model

- Binds loopback by default. Passing a non-loopback `host` is an explicit
  operator decision.
- When bound to a loopback host (`127.0.0.1`, any other `127.0.0.0/8`
  address, `::1`, or `localhost`), requests must name a loopback host in their
  `Host` header: `localhost` in any case (including `*.localhost` and an
  optional trailing dot), a `127.0.0.0/8` address, `::1`, or an IPv4-mapped
  loopback address. Anything else gets `403`, including `/healthz`, `/status`,
  and `OPTIONS`; `403` responses carry the same security headers as other
  responses. This blocks DNS rebinding, where an attacker-controlled hostname
  resolves to the loopback listener. Missing `Host` headers are allowed
  because they cannot name an attacker domain (Bun rejects HTTP/1.1 requests
  without one before they reach the handler); empty or malformed values are
  rejected. `allowForeignHost: true` disables the check. A non-loopback bind
  skips it automatically, because that bind is already an explicit decision to
  expose the server.
- Path resolution rejects empty values, NUL/control characters, backslashes,
  absolute paths, drive prefixes, and `.`/`..` segments (including encoded
  forms), then compares real paths so symlinks cannot escape the mount root.
  Only regular files are served; directories are never listed.
- Token comparison is constant-time. Tokens are generated from 32 random bytes
  when a token mount has no configured token.
- Responses set CSP, `nosniff`, `no-referrer`, a `same-origin`
  cross-origin-resource-policy, and a restrictive permissions policy. There is
  no wildcard CORS: plugin pages are same-origin static documents and the host
  should serve or embed them from the same page-server origin. HTML is
  `no-store`; assets cache for one hour. The CSP allows inline styles/scripts
  because plugin pages are self-contained HTML files, and intentionally omits
  `frame-ancestors` so host webviews/iframes can embed pages.
- `/status` exposes mount metadata only: no token, cookie, or filesystem root.

## Tests

```sh
cd packages/page-server
bun test
```

Tests are offline and deterministic: temporary directories plus `fetch`
against a server bound to port `0`, and real short-lived TCP probes for the
port broker.
