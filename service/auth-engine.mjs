import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const suffix = process.platform === "win32" ? ".exe" : "";
export const authBinary = fileURLToPath(new URL(`../core/bdf_auth_cli${suffix}`, import.meta.url));
const verifierPattern = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
let active = 0;

export function runAuth(command, fields, { raw = false } = {}) {
  const input = fields.map((field) => Buffer.from(String(field ?? ""), "utf8"));
  if (input.some((field) => field.length > 256 || field.includes(0))) {
    return Promise.resolve(command === "login" || command === "access" ? "denied" : "invalid");
  }
  if (active >= 8) {
    const error = new Error("Authentication service is busy");
    error.code = "AUTH_BUSY";
    return Promise.reject(error);
  }
  active += 1;
  return new Promise((resolve, reject) => {
    const child = execFile(authBinary, [command], {
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: raw ? 4 * 1024 * 1024 : 4096
    }, (error, stdout) => {
      active -= 1;
      if (error) {
        const failure = new Error("C authentication helper failed");
        failure.code = "AUTH_ENGINE";
        reject(failure);
      } else {
        resolve(raw ? stdout.replace(/\r?\n$/, "") : stdout.trim());
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.map((field) => field.toString("hex")).join("\n") + "\n");
  });
}

export function isVerifier(value) {
  return verifierPattern.test(value);
}
