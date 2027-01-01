// The output of a remote command is an octet stream.
//
// #186: a multi-byte character can straddle two packets, so decoding a
// packet on its own turns the split bytes into replacement characters.
// backend.mjs cannot be imported here — it binds a port on import — so the
// decode is checked against the source, the way this repository checks the
// rest of backend.mjs.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("the output of a remote command", () => {
  it("is decoded as a stream, not packet by packet", async () => {
    const source = await readFile("apps/desktop/server/backend.mjs", "utf8");

    // Each stream keeps its own decoder, so a character split across two
    // packets is put back together.
    expect(source).toContain("stdout += stdoutDecoder.write(chunk);");
    expect(source).toContain("stderr += stderrDecoder.write(chunk);");

    // What is left when the output closes is flushed, so a character cut
    // short by the close is not dropped.
    expect(source).toContain("stdout += stdoutDecoder.end();");
    expect(source).toContain("stderr += stderrDecoder.end();");

    // A packet decoded on its own is what turned a split character into
    // replacement characters.
    expect(source).not.toContain("stdout += chunk.toString(");
    expect(source).not.toContain("stderr += chunk.toString(");
  });

  it("keeps a character that straddles two packets whole", async () => {
    // The rule the decode above follows, checked on the decoder the backend
    // uses: the bytes of one character may arrive in two packets, and the
    // character is whole once they are put together.
    const { StringDecoder } = await import("node:string_decoder");
    const decoder = new StringDecoder("utf8");

    // U+2500 BOX DRAWINGS LIGHT HORIZONTAL is E2 94 80.
    expect(decoder.write(Buffer.from([0xe2, 0x94]))).toBe("");
    expect(decoder.write(Buffer.from([0x80]))).toBe("\u2500");
    expect(decoder.end()).toBe("");

    // A character the close cut short is flushed as the replacement
    // character rather than dropped.
    const cutShort = new StringDecoder("utf8");
    cutShort.write(Buffer.from([0xe2, 0x94]));
    expect(cutShort.end()).toBe("\uFFFD");
  });
});
