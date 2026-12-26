import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Contract for the phone-run benchmark flows in docs/benchmarks/phone-run-flows.
 *
 * A flow only proves its action worked when the final assertion target is
 * false before the action and true after it:
 *
 * - Appearance flows end with `extendedWaitUntil visible <T>` then
 *   `assertVisible <T>`, and an `assertNotVisible <T>` step must appear before
 *   the action (the tap under test, or launchApp for launch-only flows).
 * - Disappearance flows (calculator clear and backspace) end with
 *   `extendedWaitUntil notVisible <T>` then `assertNotVisible <T>`; <T> must
 *   be absent before the setup steps and visibly present right before the
 *   action tap, so the tap is what removes it.
 * - No bare `assertVisible` without an immediately preceding
 *   `extendedWaitUntil visible` for the same target.
 */

interface FlowStep {
  cmd: string;
  text?: string;
  visible?: string;
  notVisible?: string;
  timeout?: number;
}

interface ParsedFlow {
  appId: string;
  steps: FlowStep[];
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to the raw trimmed value
    }
  }
  return trimmed;
}

function parseFlow(text: string): ParsedFlow {
  const appId = (text.match(/^appId:\s*(\S+)/m) ?? [])[1] ?? "";
  const lines = text.split(/\r?\n/);
  const steps: FlowStep[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const m = line.match(/^\s*-\s+(\w+):?\s*(.*)$/);
    if (!m) {
      i++;
      continue;
    }
    const cmd = m[1] ?? "";
    const rest = (m[2] ?? "").trim();
    if (cmd === "extendedWaitUntil") {
      const step: FlowStep = { cmd, timeout: 5000 };
      i++;
      while (i < lines.length && /^\s+\S/.test(lines[i] ?? "")) {
        const sub = (lines[i] ?? "").trim();
        const v = sub.match(/^visible:\s*(.*)$/);
        const nv = sub.match(/^notVisible:\s*(.*)$/);
        const t = sub.match(/^timeout:\s*(\d+)/);
        if (v) step.visible = unquote(v[1] ?? "");
        if (nv) step.notVisible = unquote(nv[1] ?? "");
        if (t) step.timeout = Number(t[1]);
        i++;
      }
      steps.push(step);
      continue;
    }
    const step: FlowStep = { cmd };
    if (rest) step.text = unquote(rest);
    steps.push(step);
    i++;
  }
  return { appId, steps };
}

function flowProblems(file: string, flow: ParsedFlow): string[] {
  const problems: string[] = [];
  const { steps } = flow;
  if (steps.length < 3) {
    problems.push(`${file}: expected at least 3 steps, got ${steps.length}`);
    return problems;
  }
  const last = steps[steps.length - 1];
  const prev = steps[steps.length - 2];
  if (!last || (last.cmd !== "assertVisible" && last.cmd !== "assertNotVisible") || !last.text) {
    problems.push(`${file}: last step must be assertVisible/assertNotVisible with a target`);
    return problems;
  }
  const target = last.text;
  const disappearance = last.cmd === "assertNotVisible";
  if (!prev || prev.cmd !== "extendedWaitUntil") {
    problems.push(`${file}: final assertion on "${target}" must be awaited by extendedWaitUntil`);
  } else if (disappearance) {
    if (prev.notVisible !== target) {
      problems.push(`${file}: flow must end with extendedWaitUntil notVisible "${target}"`);
    }
  } else if (prev.visible !== target) {
    problems.push(`${file}: flow must end with extendedWaitUntil visible "${target}"`);
  }

  for (let s = 0; s < steps.length; s++) {
    const step = steps[s];
    if (step?.cmd !== "assertVisible") continue;
    const before = steps[s - 1];
    if (!before || before.cmd !== "extendedWaitUntil" || before.visible !== step.text) {
      problems.push(
        `${file}: bare assertVisible "${step.text ?? ""}" without extendedWaitUntil visible before it`,
      );
    }
  }

  const tapIndexes = steps
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.cmd === "tapOn")
    .map(({ idx }) => idx);
  const launchIndex = steps.findIndex((s) => s.cmd === "launchApp");
  const lastTap = tapIndexes.length > 0 ? tapIndexes[tapIndexes.length - 1] : undefined;
  const actionIndex = lastTap ?? launchIndex;
  if (actionIndex === -1 || actionIndex === undefined) {
    problems.push(`${file}: no action step (tapOn or launchApp)`);
    return problems;
  }

  if (disappearance) {
    const preChecked = steps
      .slice(0, actionIndex)
      .some((s) => s.cmd === "assertNotVisible" && s.text === target);
    if (!preChecked) {
      problems.push(`${file}: disappearance target "${target}" must be asserted not visible before setup`);
    }
    const provenPresent = steps
      .slice(0, actionIndex)
      .some((s) => s.cmd === "extendedWaitUntil" && s.visible === target);
    if (!provenPresent) {
      problems.push(`${file}: disappearance target "${target}" must be waited visible before the action tap`);
    }
  } else {
    const preChecked = steps
      .slice(0, actionIndex)
      .some((s) => s.cmd === "assertNotVisible" && s.text === target);
    if (!preChecked) {
      problems.push(
        `${file}: appearance target "${target}" must be asserted not visible before the action (false before, true after)`,
      );
    }
  }
  return problems;
}

const flowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "docs",
  "benchmarks",
  "phone-run-flows",
);

function readFlow(rel: string): ParsedFlow {
  return parseFlow(readFileSync(join(flowsDir, rel), "utf8"));
}

function flowFiles(): string[] {
  const top = readdirSync(flowsDir)
    .filter((f) => /^\d\d-.*\.yaml$/.test(f))
    .map((f) => f)
    .sort();
  const vivo = readdirSync(join(flowsDir, "vivo"))
    .filter((f) => /^\d\d-.*\.yaml$/.test(f))
    .map((f) => join("vivo", f))
    .sort();
  return [...top, ...vivo];
}

describe("phone-run flow contract", () => {
  it("finds the A03 and Vivo flow sets", () => {
    const files = flowFiles();
    expect(files).toHaveLength(14);
    expect(files[0]).toBe("01-open-calculator.yaml");
  });

  for (const file of flowFiles()) {
    it(`${file} asserts false-before/true-after and ends awaited`, () => {
      expect(flowProblems(file, readFlow(file))).toEqual([]);
    });
  }

  it("calculator clear and backspace do not end by asserting AC visible", () => {
    for (const file of ["02-calculator-clear.yaml", "03-calculator-backspace.yaml"]) {
      const { steps } = readFlow(file);
      const last = steps[steps.length - 1];
      expect(last?.cmd, file).toBe("assertNotVisible");
      expect(last?.text, file).not.toBe("AC");
    }
  });

  it("clock timer flow does not assert the shared Start label", () => {
    const { steps } = readFlow("07-clock-timer.yaml");
    const last = steps[steps.length - 1];
    expect(last?.text).not.toBe("Start");
  });

  it("vivo scientific flow waits for its target instead of a bare assert", () => {
    const { steps } = readFlow(join("vivo", "03-vivo-calculator-scientific.yaml"));
    const waited = steps.some(
      (s) => s.cmd === "extendedWaitUntil" && s.visible === "Exchange rate",
    );
    expect(waited).toBe(true);
  });
});
