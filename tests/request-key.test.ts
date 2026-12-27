import { describe, expect, it } from "vitest";
import { serializeFirefoxRequestBody } from "../src/background/recorder-types";
import {
  buildRequestKey,
  canonicalizeRequestBody,
  hashRequestBodySync,
  parseRequestKey
} from "../src/core/request-key";

describe("request-key", () => {
  it("canonicalizes JSON payloads with sorted keys and ignores whitespace differences", () => {
    const a = canonicalizeRequestBody('{\n  "b": 2,\n  "a": { "y": 1, "x": 2 }\n}');
    const b = canonicalizeRequestBody('{"a":{"x":2,"y":1},"b":2}');
    expect(a).toBe(b);
    expect(hashRequestBodySync(a)).toBe(hashRequestBodySync(b));
    expect(hashRequestBodySync(a)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("produces distinct hashes for different GraphQL / RPC payloads", () => {
    const q1 = hashRequestBodySync(JSON.stringify({ operationName: "GetItems", variables: { id: 1 } }));
    const q2 = hashRequestBodySync(JSON.stringify({ operationName: "GetItems", variables: { id: 2 } }));
    expect(q1).not.toBe(q2);
  });

  it("builds and parses GET vs POST body-keyed request keys", () => {
    expect(buildRequestKey("GET", "https://api.example.com/data")).toBe("https://api.example.com/data");
    const postKey = buildRequestKey("POST", "https://api.example.com/graphql", "0123456789abcdef");
    expect(postKey).toBe("POST https://api.example.com/graphql#body=0123456789abcdef");
    expect(parseRequestKey(postKey)).toEqual({
      method: "POST",
      url: "https://api.example.com/graphql",
      bodyHash: "0123456789abcdef"
    });
    expect(parseRequestKey("https://api.example.com/data")).toEqual({
      method: "GET",
      url: "https://api.example.com/data",
      bodyHash: ""
    });
  });

  it("serializes Firefox requestBody from raw bytes and sorted formData", () => {
    const rawBytes = new TextEncoder().encode('{"query":"{ me { id } }"}');
    expect(serializeFirefoxRequestBody({ raw: [{ bytes: rawBytes.buffer }] })).toBe(
      '{"query":"{ me { id } }"}'
    );

    const formSerialized = serializeFirefoxRequestBody({
      formData: {
        z: ["last"],
        a: ["first", "second"]
      }
    });
    expect(formSerialized).toBe("a=first&a=second&z=last");
  });
});
