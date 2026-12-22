import { describe, expect, it } from "vitest";
import { interpretCommandMark } from "./command-marks";

describe("interpretCommandMark", () => {
  it("reads the four marks", () => {
    expect(interpretCommandMark("A")).toEqual({ kind: "prompt-start" });
    expect(interpretCommandMark("B")).toEqual({ kind: "command-start" });
    expect(interpretCommandMark("C")).toEqual({ kind: "output-start" });
    expect(interpretCommandMark("D;0")).toEqual({ kind: "command-end", exitCode: 0 });
    expect(interpretCommandMark("D;130")).toEqual({ kind: "command-end", exitCode: 130 });
  });

  it("accepts extra parameters", () => {
    expect(interpretCommandMark("A;cl=m")).toEqual({ kind: "prompt-start" });
    expect(interpretCommandMark("D;1;some=thing")).toEqual({ kind: "command-end", exitCode: 1 });
  });

  it("ends a command without a status when it is missing or malformed", () => {
    expect(interpretCommandMark("D")).toEqual({ kind: "command-end", exitCode: undefined });
    expect(interpretCommandMark("D;not-a-number")).toEqual({
      kind: "command-end",
      exitCode: undefined,
    });
  });

  it("ignores unknown or empty directives", () => {
    expect(interpretCommandMark("Z;1")).toBeNull();
    expect(interpretCommandMark("")).toBeNull();
    expect(interpretCommandMark(";")).toBeNull();
  });
});
