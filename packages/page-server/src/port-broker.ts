/**
 * In-process port broker.
 *
 * Plugin stages and overlays need real sockets, but hardcoding one port per
 * plugin guarantees collisions. A broker hands out ports from a preferred
 * range, probes that the OS can actually bind them, falls back to an ephemeral
 * port, and keeps a lease so two callers in this process never receive the
 * same port.
 */

export const DEFAULT_PORT_RANGE_START = 43110;
export const DEFAULT_PORT_RANGE_END = 43199;

export interface PortBrokerOptions {
  /** First port in the preferred range. Defaults to 43110. */
  readonly start?: number;
  /** Last port in the preferred range. Defaults to 43199. */
  readonly end?: number;
  /** Interface used for bind probes. Defaults to 127.0.0.1. */
  readonly host?: string;
}

/** Ports leased by any broker in this process, mapped to their owner. */
const LEASES = new Map<number, PortBroker>();

function assertUsablePort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`${label} must be an integer in 1..65535`);
  }
}

/**
 * Probe a port by binding a short-lived TCP listener. Returns the actual port
 * (useful for port 0) or `undefined` when the port cannot be bound.
 */
interface TcpListener {
  readonly port: number;
  stop(closeActiveConnections?: boolean): void;
}

export function probePort(host: string, port: number): number | undefined {
  let listener: TcpListener | undefined;
  try {
    listener = Bun.listen({
      hostname: host,
      port,
      socket: {
        open() {},
        close() {},
        data() {},
        error() {},
      },
    });
    return listener.port;
  } catch {
    return undefined;
  } finally {
    try {
      listener?.stop(true);
    } catch {
      // The listener already closed itself; nothing to release.
    }
  }
}

export class PortBroker {
  readonly host: string;
  readonly start: number;
  readonly end: number;
  private cursor: number;

  constructor(options: PortBrokerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.start = options.start ?? DEFAULT_PORT_RANGE_START;
    this.end = options.end ?? DEFAULT_PORT_RANGE_END;
    assertUsablePort(this.start, "Range start");
    assertUsablePort(this.end, "Range end");
    if (this.end < this.start) throw new RangeError("Range end must be >= range start");
    this.cursor = this.start;
  }

  /** Ports this broker currently holds. */
  get leases(): number[] {
    const owned: number[] = [];
    for (const [port, owner] of LEASES) if (owner === this) owned.push(port);
    return owned.sort((a, b) => a - b);
  }

  /**
   * Lease a free port. `preferred` is tried first, then the configured range,
   * then an OS-assigned ephemeral port. `0` requests ephemeral directly.
   */
  acquire(preferred?: number): number {
    if (preferred !== undefined) {
      if (preferred === 0) return this.acquireEphemeral();
      assertUsablePort(preferred, "Preferred port");
      if (!LEASES.has(preferred)) {
        const actual = probePort(this.host, preferred);
        if (actual !== undefined && !LEASES.has(actual)) return this.lease(actual);
      }
    }

    const size = this.end - this.start + 1;
    for (let offset = 0; offset < size; offset++) {
      const port = this.start + ((this.cursor + offset) % size);
      if (LEASES.has(port)) continue;
      if (probePort(this.host, port) !== undefined) {
        this.cursor = this.start + ((this.cursor + offset + 1) % size);
        return this.lease(port);
      }
    }

    return this.acquireEphemeral();
  }

  /** Release a lease owned by this broker. Returns whether it was held. */
  release(port: number): boolean {
    if (LEASES.get(port) !== this) return false;
    LEASES.delete(port);
    return true;
  }

  /** Release every lease held by this broker. */
  releaseAll(): void {
    for (const port of this.leases) LEASES.delete(port);
  }

  private acquireEphemeral(): number {
    for (let attempt = 0; attempt < 8; attempt++) {
      const actual = probePort(this.host, 0);
      if (actual !== undefined && actual > 0 && !LEASES.has(actual)) return this.lease(actual);
    }
    throw new Error("Unable to allocate an ephemeral port");
  }

  private lease(port: number): number {
    LEASES.set(port, this);
    return port;
  }
}
