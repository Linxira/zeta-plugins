import { describe, expect, test } from "bun:test";
import {
  hostnameFromHostHeader,
  isLoopbackHost,
  isLoopbackHostHeader,
} from "../src/host";

describe("isLoopbackHost", () => {
  test("accepts loopback names and addresses", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "app.localhost",
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.255",
      "127.0.0.1.",
      "::1",
      "0:0:0:0:0:0:0:1",
      "[::1]",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
    ]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
  });

  test("rejects foreign and malformed names", () => {
    for (const host of [
      "",
      " ",
      "localhost.evil.example",
      "evil.example",
      "localhost..",
      ".localhost",
      "128.0.0.1",
      "10.0.0.1",
      "0.0.0.0",
      "::2",
      "[::2]",
      "::ffff:7e00:1",
      "[::1",
      "localhost:43110",
    ]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe("hostnameFromHostHeader", () => {
  test("strips ports and keeps IPv6 brackets", () => {
    expect(hostnameFromHostHeader("localhost")).toBe("localhost");
    expect(hostnameFromHostHeader("localhost:43110")).toBe("localhost");
    expect(hostnameFromHostHeader(" LOCALHOST:80 ")).toBe("LOCALHOST");
    expect(hostnameFromHostHeader("127.0.0.1:43110")).toBe("127.0.0.1");
    expect(hostnameFromHostHeader("[::1]")).toBe("[::1]");
    expect(hostnameFromHostHeader("[::1]:43110")).toBe("[::1]");
  });

  test("rejects empty and malformed authorities", () => {
    for (const value of [
      "",
      " ",
      ":80",
      "localhost:",
      "localhost:not-a-port",
      "localhost:70000",
      "127.0.0.1:1:2",
      "[::1",
      "[::1]80",
    ]) {
      expect(hostnameFromHostHeader(value)).toBeUndefined();
    }
  });
});

describe("isLoopbackHostHeader", () => {
  test("allows a missing Host header", () => {
    expect(isLoopbackHostHeader(null)).toBe(true);
  });

  test("requires a loopback hostname when the header is present", () => {
    expect(isLoopbackHostHeader("localhost:43110")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:43110")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1")).toBe(true);
    expect(isLoopbackHostHeader("evil.example")).toBe(false);
    expect(isLoopbackHostHeader("localhost.evil.example")).toBe(false);
    expect(isLoopbackHostHeader("")).toBe(false);
    expect(isLoopbackHostHeader("[::1")).toBe(false);
  });
});
