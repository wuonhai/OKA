import { describe, expect, test } from "vitest";
import endpointsSrc from "../api/endpoints.ts?raw";
import typesSrc from "../types/index.ts?raw";
import { extractEmbedTokenFromUrl } from "../api/embed.ts";

describe("v2 Go + Web contract hygiene", () => {
  test("removes all dead/deprecated routes and mock flags", () => {
    expect(endpointsSrc).not.toContain("/v1/remote/");
    expect(endpointsSrc).not.toContain("/v1/audio/transcribe");
    expect(endpointsSrc).not.toContain("/v1/mcp/servers");
    expect(typesSrc).not.toContain("e2eeRemote");
    expect(typesSrc).not.toContain("speechTranscribeReady");
    expect(typesSrc).not.toContain("remoteStatus");
    expect(typesSrc).not.toContain("isMock");
  });

  test("uses unified /v1/connectors and /v1/market/connectors routes", () => {
    expect(endpointsSrc).toContain("/v1/connectors");
    expect(endpointsSrc).toContain("/v1/market/connectors");
    expect(endpointsSrc).toContain("/v1/channels/");
  });

  test("extractEmbedTokenFromUrl strips embed_token from hash and search cleanly", () => {
    const resHash = extractEmbedTokenFromUrl("#embed_token=tok_123&tab=1", "/chat", "");
    expect(resHash.token).toBe("tok_123");
    expect(resHash.cleanUrl).toBe("/chat#tab=1");

    const resQuery = extractEmbedTokenFromUrl("", "/", "?embedToken=tok_abc&foo=bar");
    expect(resQuery.token).toBe("tok_abc");
    expect(resQuery.cleanUrl).toBe("/?foo=bar");

    expect(extractEmbedTokenFromUrl("#section", "/app", "")).toEqual({
      token: null,
      cleanUrl: null,
    });
  });
});
