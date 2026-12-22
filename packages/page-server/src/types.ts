/**
 * Public contract for the loopback page server.
 *
 * The server is deliberately renderer-neutral: it only serves files that
 * already live inside a plugin folder. It never evaluates HTML, never talks to
 * a model, and never fetches remote assets.
 */

/** Authentication mode for a mounted plugin page tree. */
export type PageAuth = "none" | "token";

/**
 * One plugin's static page tree.
 *
 * `root` is the plugin directory (relative paths are resolved against the
 * current working directory when the mount is registered). `entry` is the
 * page served for `/plugins/<pluginId>` and the URL returned by
 * `urlFor(pluginId)`; it must be a relative path inside `root`.
 */
export interface PageMount {
  readonly pluginId: string;
  readonly root: string;
  readonly entry: string;
  readonly auth?: PageAuth;
}

export interface PageServerOptions {
  /** Interface to bind. Defaults to `127.0.0.1`. */
  readonly host?: string;
  /** Preferred port. Defaults to `43110`; `0` requests an ephemeral port. */
  readonly port?: number;
  /**
   * Shared bearer token for mounts using `auth: "token"`. When omitted but a
   * token mount exists, a random token is generated and embedded in URLs from
   * `urlFor`.
   */
  readonly token?: string;
  /**
   * Accept requests whose `Host` header is not loopback while bound to a
   * loopback address. Defaults to `false`. Enabling this reopens the
   * DNS-rebinding exposure that the default check closes; it has no effect
   * when the server is bound to a non-loopback address.
   */
  readonly allowForeignHost?: boolean;
  /** Initial mounts. Later calls to `mount` may add or replace entries. */
  readonly mounts?: readonly PageMount[];
}

/**
 * A running page server. The object stays valid until `stop()` resolves;
 * `mount`/`unmount` may be called while it is running.
 */
export interface PageServerHandle {
  readonly host: string;
  readonly port: number;
  /**
   * Build the URL for a mounted plugin. With no `path`, the mount entry is
   * used. Token-authenticated mounts get a `token` query parameter.
   */
  urlFor(pluginId: string, path?: string): string;
  /** Add a mount, or replace an existing mount with the same plugin id. */
  mount(mount: PageMount): void;
  /** Remove a mount. Returns whether it existed. */
  unmount(pluginId: string): boolean;
  /** Stop accepting connections and release the port lease. */
  stop(): Promise<void>;
}
