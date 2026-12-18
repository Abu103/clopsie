export type Command =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "doctor"; json: boolean }
  | { kind: "sources"; json: boolean }
  | {
      kind: "record";
      out?: string;
      source?: string;
      maxSeconds?: number;
      fps?: number;
      microphone: boolean | string;
      cursor: boolean;
      json: boolean;
    };

function value(args: string[], index: number, flag: string): string {
  const found = args[index + 1];
  if (!found || found.startsWith("--")) throw new Error(`${flag} needs a value`);
  return found;
}

function positiveNumber(raw: string, flag: string, integer = false): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new Error(`${flag} must be a positive ${integer ? "integer" : "number"}`);
  }
  return n;
}

export function parseArgs(argv: string[]): Command {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) return { kind: "help" };
  if (argv.includes("--version") || argv.includes("-v")) return { kind: "version" };

  const command = argv[0];
  if (command === "doctor" || command === "sources") {
    for (const flag of argv.slice(1)) if (flag !== "--json") throw new Error(`unknown option: ${flag}`);
    return { kind: command, json: argv.includes("--json") };
  }
  if (command !== "record") throw new Error(`unknown command: ${command}`);

  const parsed: Extract<Command, { kind: "record" }> = {
    kind: "record",
    microphone: false,
    cursor: true,
    json: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    switch (flag) {
      case "--out":
        parsed.out = value(argv, i, flag);
        i += 1;
        break;
      case "--source":
        parsed.source = value(argv, i, flag);
        i += 1;
        break;
      case "--max":
        parsed.maxSeconds = positiveNumber(value(argv, i, flag), flag);
        i += 1;
        break;
      case "--fps":
        parsed.fps = positiveNumber(value(argv, i, flag), flag, true);
        if (parsed.fps > 120) throw new Error("--fps must be at most 120");
        i += 1;
        break;
      case "--mic":
        parsed.microphone = true;
        break;
      case "--mic-device":
        parsed.microphone = value(argv, i, flag);
        i += 1;
        break;
      case "--no-cursor":
        parsed.cursor = false;
        break;
      case "--json":
        parsed.json = true;
        break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }
  return parsed;
}
