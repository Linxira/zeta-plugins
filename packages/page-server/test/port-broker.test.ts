import { afterEach, describe, expect, test } from "bun:test";
import { PortBroker, probePort } from "../src/port-broker";
import type { PortBrokerOptions } from "../src/port-broker";

const brokers: PortBroker[] = [];

function createBroker(options: PortBrokerOptions = {}): PortBroker {
  const broker = new PortBroker(options);
  brokers.push(broker);
  return broker;
}

afterEach(() => {
  for (const broker of brokers.splice(0)) broker.releaseAll();
});

describe("PortBroker", () => {
  test("honours a preferred free port and tracks the lease", () => {
    const broker = createBroker({ start: 45400, end: 45405 });
    const initial = broker.acquire();
    expect(initial).toBeGreaterThanOrEqual(45400);
    expect(initial).toBeLessThanOrEqual(45405);
    expect(broker.release(initial)).toBe(true);

    expect(broker.acquire(initial)).toBe(initial);
    expect(broker.leases).toEqual([initial]);
    expect(broker.release(initial)).toBe(true);
    expect(broker.release(initial)).toBe(false);
    expect(broker.leases).toEqual([]);
  });

  test("never returns the same port twice while leased", () => {
    const broker = createBroker({ start: 45410, end: 45412 });
    const ports = [broker.acquire(), broker.acquire(), broker.acquire()];
    expect(new Set(ports).size).toBe(3);
    expect(broker.leases).toEqual([...ports].sort((a, b) => a - b));
  });

  test("shares leases across broker instances in one process", () => {
    const first = createBroker({ start: 45420, end: 45421 });
    const second = createBroker({ start: 45420, end: 45421 });
    const held = first.acquire();
    expect(second.acquire(held)).not.toBe(held);
    expect(second.acquire()).not.toBe(held);
  });

  test("falls back to an ephemeral port when the range is exhausted", () => {
    const broker = createBroker({ start: 45500, end: 45501 });
    const first = broker.acquire();
    const second = broker.acquire();
    expect(new Set([first, second]).size).toBe(2);

    const ephemeral = broker.acquire();
    expect(ephemeral).toBeGreaterThan(0);
    expect(ephemeral).not.toBe(first);
    expect(ephemeral).not.toBe(second);
    expect(ephemeral < 45500 || ephemeral > 45501).toBe(true);
  });

  test("releaseAll drops every lease owned by the broker", () => {
    const broker = createBroker({ start: 45510, end: 45512 });
    broker.acquire();
    broker.acquire();
    expect(broker.leases.length).toBe(2);
    broker.releaseAll();
    expect(broker.leases).toEqual([]);
  });

  test("validates ranges and preferred ports", () => {
    expect(() => new PortBroker({ start: 45520, end: 45519 })).toThrow(RangeError);
    expect(() => new PortBroker({ start: 0, end: 10 })).toThrow(RangeError);
    expect(() => new PortBroker({ start: 1, end: 70000 })).toThrow(RangeError);
    const broker = createBroker({ start: 45520, end: 45521 });
    expect(() => broker.acquire(70000)).toThrow(RangeError);
  });

  test("probePort binds and releases a real socket", () => {
    const port = probePort("127.0.0.1", 0);
    expect(port).toBeGreaterThan(0);
  });

  test("probePort sees a port occupied by another listener", () => {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {},
        close() {},
        data() {},
        error() {},
      },
    });
    try {
      expect(probePort("127.0.0.1", listener.port)).toBeUndefined();
    } finally {
      listener.stop(true);
    }
  });
});
