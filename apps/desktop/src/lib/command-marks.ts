// #756: command marks. A shell can say where a prompt, a command and its
// output begin and where the command ended, using the widely used OSC 133
// sequences:
//
//   ESC ] 133 ; A BEL           prompt start
//   ESC ] 133 ; B BEL           command start (the command line is typed)
//   ESC ] 133 ; C BEL           output start
//   ESC ] 133 ; D ; <code> BEL  command end, with its exit status
//
// (BEL may be ESC \ instead, and shells add parameters after the letter,
// such as `A;cl=m`.)
//
// The terminal library parses the byte stream (split sequences, terminators,
// malformed payloads), and this module interprets the payload it hands over.
// Nothing here consumes output: the sequence is only observed.

export type CommandMarkKind =
  | "prompt-start"
  | "command-start"
  | "output-start"
  | "command-end";

export interface CommandMarkEvent {
  kind: CommandMarkKind;
  /** The shell's exit status, when the mark carried a valid one. */
  exitCode?: number;
}

/**
 * Interpret the payload of an OSC 133 sequence, i.e. what follows `133;`
 * (`A`, `A;cl=m`, `D;130`, ...). Returns null for an unknown or malformed
 * directive, which is ignored rather than treated as an error.
 */
export function interpretCommandMark(payload: string): CommandMarkEvent | null {
  const [directive, rawStatus] = payload.split(";");
  switch (directive) {
    case "A":
      return { kind: "prompt-start" };
    case "B":
      return { kind: "command-start" };
    case "C":
      return { kind: "output-start" };
    case "D":
      return {
        kind: "command-end",
        exitCode:
          rawStatus !== undefined && /^\d+$/.test(rawStatus)
            ? Number(rawStatus)
            : undefined,
      };
    default:
      return null;
  }
}
