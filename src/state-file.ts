import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ChatStateRecord } from "./types.ts";

export const CHAT_SERVICE_NAME = "tunn-sh-chat" as const;

export function resolveChatStateFile(sockPath: string): string {
  return join(dirname(sockPath), "chat.json");
}

export function writeChatStateFile(stateFile: string, record: ChatStateRecord): void {
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = join(
    dir,
    `.${basename(stateFile)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify(record, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, stateFile);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

export function removeChatStateFileIfOwned(
  stateFile: string,
  expected: { readonly pid: number; readonly port: number },
): boolean {
  let raw: string;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const obj = parsed as Record<string, unknown>;
  if (obj["pid"] !== expected.pid || obj["port"] !== expected.port) {
    return false;
  }

  try {
    unlinkSync(stateFile);
    return true;
  } catch {
    return false;
  }
}
