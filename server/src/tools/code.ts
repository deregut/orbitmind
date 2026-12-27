import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";

/**
 * Server-side JS execution via quickjs-emscripten, with hard time and memory
 * limits and no network access.
 */

export interface CodeOutput {
  stdout: string;
  result: string;
}

const MAX_MEMORY = 64 * 1024 * 1024;

export async function runQuickJS(code: string, timeoutSec = 10): Promise<CodeOutput> {
  const timeoutMs = Math.max(100, Math.min((Number(timeoutSec) || 10) * 1000, 30_000));
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime({
    memoryLimitBytes: MAX_MEMORY,
    maxStackSizeBytes: 1024 * 1024,
    interruptHandler: shouldInterruptAfterDeadline(Date.now() + timeoutMs),
  });
  const vm = runtime.newContext();

  const stdout: string[] = [];
  const consoleObj = vm.newObject();
  let stdoutBytes = 0;
  const pushFn = vm.newFunction("push", (...args) => {
    const line = args
      .map((a) => {
        const v = vm.dump(a);
        return typeof v === "string" ? v : JSON.stringify(v);
      })
      .join(" ");
    if (stdoutBytes < 64_000) {
      stdout.push(line.slice(0, 64_000 - stdoutBytes));
      stdoutBytes += line.length;
    }
  });
  vm.setProp(consoleObj, "log", pushFn);
  vm.setProp(consoleObj, "info", pushFn);
  vm.setProp(consoleObj, "warn", pushFn);
  vm.setProp(consoleObj, "error", pushFn);
  vm.setProp(vm.global, "console", consoleObj);

  const res = vm.evalCode(code, "orbitmind.js");
  try {
    if (res.error) {
      const err = vm.dump(res.error);
      return { stdout: stdout.join("\n"), result: `Error: ${err}` };
    }
    const value = vm.dump(res.value);
    return {
      stdout: stdout.join("\n"),
      result: value === undefined ? "" : typeof value === "object" && value !== null ? JSON.stringify(value) : String(value),
    };
  } finally {
    if (res.error) res.error.dispose();
    else res.value.dispose();
    pushFn.dispose();
    consoleObj.dispose();
    vm.dispose();
    runtime.dispose();
  }
}
