import { spawn } from "node:child_process";
import { TOOL_LIMITS, ToolFault } from "./limits.ts";

export interface OcrPageRequest {
  png: Uint8Array;
  language: "eng";
  signal: AbortSignal;
  maxOutputChars: number;
}

/** Trusted application code supplies this adapter. Implementations must stop work on signal. */
export interface OfflineOcrAdapter {
  readonly id: string;
  readonly offline: true;
  recognizePng(request: OcrPageRequest): Promise<string>;
}

/** Uses a preinstalled offline Tesseract and eng.traineddata. Never downloads models. */
export function createTesseractAdapter(): OfflineOcrAdapter {
  return {
    id: "tesseract-stdin-eng", offline: true,
    recognizePng({ png, signal, maxOutputChars }) {
      if (signal.aborted) return Promise.reject(new ToolFault("cancelled", "OCR was cancelled."));
      return new Promise<string>((resolve, reject) => {
        // No shell, caller-supplied flags, paths, config files or inherited secrets.
        const child = spawn("tesseract", ["stdin", "stdout", "-l", "eng", "--psm", "6", "quiet"], {
          stdio: ["pipe", "pipe", "pipe"], shell: false,
          env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", OMP_THREAD_LIMIT: "1", LANG: "C" },
        });
        const output: Buffer[] = [];
        let outputBytes = 0;
        let errorBytes = 0;
        let fault: ToolFault | undefined;
        const stop = (reason: ToolFault) => { fault ??= reason; child.kill("SIGKILL"); };
        const abort = () => stop(new ToolFault(signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled", "OCR stopped before completion."));
        const timer = setTimeout(() => stop(new ToolFault("timeout", "OCR time limit exceeded.")), TOOL_LIMITS.ocrTimeoutMs);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        child.stdout.on("data", (data: Buffer) => {
          outputBytes += data.length;
          if (outputBytes > maxOutputChars * 4) stop(new ToolFault("resource_limit", "OCR output limit exceeded."));
          else output.push(data);
        });
        child.stderr.on("data", (data: Buffer) => {
          errorBytes += data.length;
          if (errorBytes > TOOL_LIMITS.maxOcrStderrBytes) stop(new ToolFault("resource_limit", "OCR diagnostic limit exceeded."));
        });
        child.stdin.on("error", () => { /* EPIPE is reflected in the process result. */ });
        child.on("error", () => { fault ??= new ToolFault("adapter_unavailable", "Install offline Tesseract with English language data to enable OCR."); });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          if (fault) { reject(fault); return; }
          if (code !== 0) { reject(new ToolFault("adapter_failed", "Offline OCR failed; verify Tesseract and English language data.")); return; }
          const text = Buffer.concat(output).toString("utf8").trim();
          if (text.length > maxOutputChars) { reject(new ToolFault("resource_limit", "OCR output limit exceeded.")); return; }
          resolve(text);
        });
        child.stdin.end(png);
      });
    },
  };
}
