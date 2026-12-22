// #756: command marks. A shell can say where a prompt, a command and its
// output begin and where the command ended, using the widely used OSC 133
// sequences:
//
//   ESC ] 133 ; A BEL        prompt start
//   ESC ] 133 ; B BEL        command start (the command line is typed)
//   ESC ] 133 ; C BEL        output start
//   ESC ] 133 ; D ; <code> BEL  command end, with its exit status
//
// (BEL may be ESC \ instead, and shells add parameters after the letter,
// such as `A;cl=m`.)
//
// The parser observes the output stream and never consumes it: the caller
// writes every byte to the terminal exactly as before. It tolerates marks
// split across chunks, malformed parameters and out-of-order letters, and
// keeps bounded memory while a sequence is unterminated.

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

/** Longest OSC payload kept; a longer one is discarded as malformed. */
const MAX_OSC_LENGTH = 4096;

type ParserState = "ground" | "escape" | "osc" | "osc-escape";

export class CommandMarkParser {
  private state: ParserState = "ground";
  private osc = "";
  private oscOverflow = false;
  /** A command started (B) and has not ended (D) yet. */
  private commandOpen = false;

  feed(data: string): CommandMarkEvent[] {
    const events: CommandMarkEvent[] = [];

    for (const character of data) {
      switch (this.state) {
        case "ground":
          if (character === "\u001b") {
            this.state = "escape";
          }
          break;
        case "escape":
          if (character === "]") {
            this.state = "osc";
            this.osc = "";
            this.oscOverflow = false;
          } else if (character !== "\u001b") {
            // Any other escape sequence is not ours; its remainder is
            // ordinary text as far as marks are concerned.
            this.state = "ground";
          }
          break;
        case "osc":
          if (character === "\u0007") {
            this.finishOsc(events);
          } else if (character === "\u001b") {
            this.state = "osc-escape";
          } else {
            this.appendToOsc(character);
          }
          break;
        case "osc-escape":
          if (character === "\\") {
            this.finishOsc(events);
          } else {
            // Not a string terminator: the escape was part of the payload.
            this.appendToOsc(`\u001b${character}`);
            this.state = "osc";
          }
          break;
      }
    }

    return events;
  }

  private appendToOsc(text: string) {
    if (this.oscOverflow) {
      return;
    }
    if (this.osc.length + text.length > MAX_OSC_LENGTH) {
      this.oscOverflow = true;
      this.osc = "";
      return;
    }
    this.osc += text;
  }

  private finishOsc(events: CommandMarkEvent[]) {
    const payload = this.osc;
    const overflow = this.oscOverflow;
    this.state = "ground";
    this.osc = "";
    this.oscOverflow = false;

    if (overflow || !payload.startsWith("133;")) {
      return;
    }

    const [, directive] = payload.split(";");
    switch (directive) {
      case "A":
        // A new prompt means the previous command is over, even if its end
        // mark never arrived.
        this.commandOpen = false;
        events.push({ kind: "prompt-start" });
        break;
      case "B":
        this.commandOpen = true;
        events.push({ kind: "command-start" });
        break;
      case "C":
        if (this.commandOpen) {
          events.push({ kind: "output-start" });
        }
        break;
      case "D": {
        if (!this.commandOpen) {
          break;
        }
        this.commandOpen = false;
        const rawStatus = payload.split(";")[2];
        const exitCode =
          rawStatus !== undefined && /^\d+$/.test(rawStatus)
            ? Number(rawStatus)
            : undefined;
        events.push({ kind: "command-end", exitCode });
        break;
      }
      default:
        // Unknown or malformed directive: ignored, never an error.
        break;
    }
  }
}
