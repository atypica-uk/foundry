import { describe, expect, it } from "vitest";
import {
  normalizeEgressPolicy,
  parseEgressOrigin,
  validateEgressMethods,
} from "../../src/plugins/egress";

describe("egress policy", () => {
  it("parses bare hosts, explicit ports and IP literals into exact origins", () => {
    expect(parseEgressOrigin("docs.example.com")).toEqual({
      scheme: "https:",
      hostname: "docs.example.com",
      port: 443,
      origin: "https://docs.example.com:443",
      authority: "docs.example.com",
    });
    expect(parseEgressOrigin("docs.example.com:8443")).toEqual({
      scheme: "https:",
      hostname: "docs.example.com",
      port: 8443,
      origin: "https://docs.example.com:8443",
      authority: "docs.example.com:8443",
    });
    expect(parseEgressOrigin("HTTPS://Docs.Example.COM:443")).toEqual({
      scheme: "https:",
      hostname: "docs.example.com",
      port: 443,
      origin: "https://docs.example.com:443",
      authority: "docs.example.com",
    });
    expect(parseEgressOrigin("http://127.0.0.1:8080")).toEqual({
      scheme: "http:",
      hostname: "127.0.0.1",
      port: 8080,
      origin: "http://127.0.0.1:8080",
      authority: "127.0.0.1:8080",
    });
    expect(parseEgressOrigin("http://[::1]:8080")).toEqual({
      scheme: "http:",
      hostname: "[::1]",
      port: 8080,
      origin: "http://[::1]:8080",
      authority: "[::1]:8080",
    });
  });

  it("rejects non-origin, wildcard, userinfo and unsupported hosts", () => {
    for (const value of [
      "",
      " docs.example.com",
      "docs.example.com ",
      "*.example.com",
      "https://user@docs.example.com",
      "https://user:pass@docs.example.com",
      "https://docs.example.com/path",
      "https://docs.example.com?q=1",
      "https://docs.example.com#fragment",
      "ftp://docs.example.com",
      "https://docs.example.com:",
      "http://",
      "http://docs.example.com:0",
      "http://docs.example.com:65536",
      "https://docs.example.com\u0000",
    ]) {
      expect(() => parseEgressOrigin(value), value).toThrow();
    }
  });

  it("validates uppercase HTTP method lists", () => {
    expect(validateEgressMethods(["GET", "HEAD", "POST"])).toBeUndefined();
    for (const [methods, pattern] of [
      [[], /non-empty/i],
      [["get"], /uppercase/i],
      [["GET "], /token/i],
      [["GET", "GET"], /duplicated/i],
      [["CONNECT"], /not allowed/i],
      [["TRACE"], /not allowed/i],
      [["PRI"], /not allowed/i],
      [["BAD(METHOD)"], /token/i],
    ] as const) {
      expect(validateEgressMethods([...methods])).toMatch(pattern);
    }
  });

  it("normalizes defaults and rejects invalid policies", () => {
    expect(normalizeEgressPolicy(undefined)).toEqual({
      origins: new Set(),
      methods: new Set(["GET", "HEAD"]),
    });
    expect(
      normalizeEgressPolicy({ hosts: ["docs.example.com", "http://127.0.0.1:8080"] }),
    ).toEqual({
      origins: new Set(["https://docs.example.com:443", "http://127.0.0.1:8080"]),
      methods: new Set(["GET", "HEAD"]),
    });
    expect(normalizeEgressPolicy({ hosts: ["docs.example.com"], methods: ["POST"] })).toEqual({
      origins: new Set(["https://docs.example.com:443"]),
      methods: new Set(["POST"]),
    });
    expect(() => normalizeEgressPolicy({ hosts: ["*"] })).toThrow(/wildcards/i);
    expect(() => normalizeEgressPolicy({ hosts: ["docs.example.com"], methods: ["get"] })).toThrow(
      /uppercase/i,
    );
    expect(() => normalizeEgressPolicy({ hosts: ["docs.example.com"], methods: ["TRACE"] })).toThrow(
      /not allowed/i,
    );
  });
});
