import { clearRememberedSecrets, rememberSecret } from "./redact.js";

export type Env = Record<string, string | undefined>;

export const GENERIC_KEY_ENV = "CLOPSIE_API_KEY";

/** Build the provider-specific environment variable name. */
export function providerEnvSuffix(providerId: string): string {
  return providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function providerKeyEnvName(providerId: string): string {
  return `CLOPSIE_API_KEY_${providerEnvSuffix(providerId)}`;
}

export interface EnvironmentKey {
  source: string;
  value: string;
}

/** Read a provider key from the process environment without logging it. */
export function findApiKeyInEnv(env: Env, providerId: string): EnvironmentKey | null {
  for (const name of [providerKeyEnvName(providerId), GENERIC_KEY_ENV]) {
    const raw = env[name];
    if (typeof raw === "string" && raw.trim() !== "") {
      return { source: name, value: raw.trim() };
    }
  }
  return null;
}

/** Return only the variable name that supplies a key, never its value. */
export function keyEnvSource(env: Env, providerId?: string): string | null {
  if (providerId) {
    const providerName = providerKeyEnvName(providerId);
    const providerValue = env[providerName];
    if (typeof providerValue === "string" && providerValue.trim() !== "") return providerName;
  }
  const generic = env[GENERIC_KEY_ENV];
  if (typeof generic === "string" && generic.trim() !== "") return GENERIC_KEY_ENV;
  return null;
}

export interface PromptStreams {
  stdin?: NodeJS.ReadStream;
  stderr?: NodeJS.WriteStream;
}

/**
 * Prompt for an API key with terminal echo disabled. The key is never echoed,
 * logged, or written anywhere.
 */
export async function promptHiddenKey(providerId: string, streams: PromptStreams = {}): Promise<string> {
  const stdin = streams.stdin ?? process.stdin;
  const stderr = streams.stderr ?? process.stderr;
  const providerEnv = providerKeyEnvName(providerId);
  const rawSetRawMode = (stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void }).setRawMode;
  if (!stdin.isTTY || typeof rawSetRawMode !== "function") {
    throw new Error(
      `No API key found for ${providerId}. Set ${providerEnv} or ${GENERIC_KEY_ENV}, or run interactively for a hidden prompt.`,
    );
  }
  const setRawMode = rawSetRawMode;

  return new Promise<string>((resolvePrompt, rejectPrompt) => {
    let value = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        setRawMode.call(stdin, false);
      } catch {
        // Terminal may already be closed.
      }
      stdin.pause();
      fn();
    };
    const onSignal = () => {
      stderr.write("\n");
      finish(() => rejectPrompt(new Error("API key prompt cancelled")));
    };
    const onEnd = () => {
      stderr.write("\n");
      finish(() => rejectPrompt(new Error(`No API key entered for ${providerId}.`)));
    };
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const char of text) {
        if (char === "\r" || char === "\n") {
          stderr.write("\n");
          const answer = value.trim();
          finish(() => resolvePrompt(answer));
          return;
        }
        if (char === "\u0003") {
          onSignal();
          return;
        }
        if (char === "\u007f" || char === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stderr.write("\b \b");
          }
          continue;
        }
        if (char >= " " && char !== "\u007f") {
          value += char;
          stderr.write("*");
        }
      }
    };

    stderr.write(`Enter API key for ${providerId} (input hidden): `);
    stdin.setEncoding("utf8");
    stdin.resume();
    setRawMode.call(stdin, true);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

export interface ResolveKeyOptions {
  env?: Env;
  promptSecret?: (providerId: string, envName: string) => Promise<string>;
}

export interface ResolvedKey extends EnvironmentKey {
  value: string;
}

/** Resolve a key from env or a hidden prompt and remember it for redaction. */
export async function resolveApiKey(providerId: string, options: ResolveKeyOptions = {}): Promise<ResolvedKey> {
  const env = options.env ?? process.env;
  const fromEnv = findApiKeyInEnv(env, providerId);
  if (fromEnv) {
    rememberSecret(fromEnv.value);
    return fromEnv;
  }

  const prompt = options.promptSecret ?? ((id: string) => promptHiddenKey(id));
  let raw: string;
  try {
    raw = await prompt(providerId, providerKeyEnvName(providerId));
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const value = raw.trim();
  if (value === "") {
    throw new Error(`API key for ${providerId} must not be empty.`);
  }
  rememberSecret(value);
  return { source: "hidden prompt", value };
}

export { clearRememberedSecrets };
