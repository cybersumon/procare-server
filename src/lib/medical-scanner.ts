import net from "node:net";

import { getMedicalStorageConfig, isProductionEnvironment } from "../config/env.js";

/**
 * Malware scanner abstraction।
 *
 * - `clamav`: ClamAV-compatible clamd TCP protocol (INSTREAM)।
 * - `disabled`: কোনো scanner নেই — production-এ fail closed।
 *
 * Development-only bypass (`MEDICAL_SCANNER_DEV_BYPASS=true`) শুধু non-production-এ
 * অনুমোদিত; তখন document `unscanned` হিসেবে চিহ্নিত হয়, কখনো `clean` নয়।
 */

export type ScanOutcome =
  | { status: "clean" }
  | { status: "infected"; signature: string }
  | { status: "scan_failed"; reason: string }
  | { status: "scanner_unavailable"; reason: string }
  | { status: "unscanned"; reason: string };

export interface MalwareScanner {
  readonly provider: "clamav" | "disabled";
  scan(data: Buffer): Promise<ScanOutcome>;
}

export class ClamAvScanner implements MalwareScanner {
  readonly provider = "clamav" as const;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;

  constructor(host: string, port: number, timeoutMs: number) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
  }

  scan(data: Buffer): Promise<ScanOutcome> {
    return new Promise<ScanOutcome>((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      let response = "";

      const finish = (outcome: ScanOutcome) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(outcome);
      };

      socket.setTimeout(this.timeoutMs);
      socket.on("timeout", () =>
        finish({ status: "scanner_unavailable", reason: "ClamAV scan timed out." }),
      );
      socket.on("error", () =>
        finish({ status: "scanner_unavailable", reason: "ClamAV scanner is unreachable." }),
      );
      socket.on("data", (chunk) => {
        response += chunk.toString("utf8");
        if (response.includes("\0")) {
          const text = response.replace(/\0/g, "").trim();
          if (text.endsWith("OK")) {
            finish({ status: "clean" });
          } else if (text.includes("FOUND")) {
            const signature = text.split(":").slice(1).join(":").replace("FOUND", "").trim();
            finish({ status: "infected", signature: signature || "Unknown signature" });
          } else {
            finish({ status: "scan_failed", reason: text || "Unexpected ClamAV response." });
          }
        }
      });
      socket.on("close", () => {
        if (!settled) finish({ status: "scan_failed", reason: "ClamAV connection closed early." });
      });

      socket.connect(this.port, this.host, () => {
        socket.write("zINSTREAM\0");
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < data.length; offset += chunkSize) {
          const chunk = data.subarray(offset, offset + chunkSize);
          const sizeHeader = Buffer.alloc(4);
          sizeHeader.writeUInt32BE(chunk.length, 0);
          socket.write(sizeHeader);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
    });
  }
}

class DisabledScanner implements MalwareScanner {
  readonly provider = "disabled" as const;

  async scan(): Promise<ScanOutcome> {
    return { status: "scanner_unavailable", reason: "Malware scanner is disabled." };
  }
}

let cachedScanner: MalwareScanner | undefined;

export function getMalwareScanner(): MalwareScanner {
  if (cachedScanner) return cachedScanner;
  const config = getMedicalStorageConfig();

  if (config.MEDICAL_SCANNER_PROVIDER === "clamav" && config.MEDICAL_CLAMAV_HOST) {
    cachedScanner = new ClamAvScanner(
      config.MEDICAL_CLAMAV_HOST,
      config.MEDICAL_CLAMAV_PORT ?? 3310,
      config.MEDICAL_CLAMAV_TIMEOUT_MS ?? 15_000,
    );
    return cachedScanner;
  }

  cachedScanner = new DisabledScanner();
  return cachedScanner;
}

export interface ScannerHealth {
  provider: "clamav" | "disabled";
  configured: boolean;
  reachable: boolean;
  reason: string | null;
}

/**
 * ClamAV connection status — clamd TCP-তে `PING` পাঠিয়ে `PONG` প্রত্যাশা করি।
 * শুধু configuration থাকলেই "connected" বলা হয় না; প্রকৃত round-trip যাচাই হয়।
 */
export async function getScannerHealth(): Promise<ScannerHealth> {
  const config = getMedicalStorageConfig();
  const provider = config.MEDICAL_SCANNER_PROVIDER;

  if (provider !== "clamav" || !config.MEDICAL_CLAMAV_HOST) {
    return {
      provider: "disabled",
      configured: false,
      reachable: false,
      reason: "ClamAV is not configured. Production uploads fail closed.",
    };
  }

  const host = config.MEDICAL_CLAMAV_HOST;
  const port = config.MEDICAL_CLAMAV_PORT ?? 3310;
  const timeoutMs = Math.min(config.MEDICAL_CLAMAV_TIMEOUT_MS ?? 15_000, 5_000);

  const reachable = await new Promise<boolean>((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let response = "";

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
      if (response.includes("PONG")) finish(true);
    });
    socket.on("close", () => finish(false));
    socket.connect(port, host, () => {
      socket.write("zPING\0");
    });
  });

  return {
    provider: "clamav",
    configured: true,
    reachable,
    reason: reachable ? null : "ClamAV clamd is not reachable at the configured host and port.",
  };
}

export function setMalwareScannerForTests(scanner: MalwareScanner | undefined): void {
  cachedScanner = scanner;
}

/**
 * Development-only bypass অনুমোদিত কিনা।
 * Production-এ কখনোই নয় — explicit config লাগে এবং production-এ hard fail।
 */
export function isDevScannerBypassAllowed(): boolean {
  const config = getMedicalStorageConfig();
  if (config.MEDICAL_SCANNER_DEV_BYPASS !== true) return false;
  if (isProductionEnvironment()) {
    throw new Error("MEDICAL_SCANNER_DEV_BYPASS is not permitted in production.");
  }
  return true;
}

/**
 * Scan চালাই — bypass শুধু dev-এ এবং explicit config-এ; তখন `unscanned`।
 * Production-এ scanner unavailable হলে fail closed (upload প্রত্যাখ্যাত)।
 */
export async function scanMedicalDocument(data: Buffer): Promise<ScanOutcome> {
  if (isDevScannerBypassAllowed()) {
    return { status: "unscanned", reason: "Development scanner bypass enabled." };
  }
  const scanner = getMalwareScanner();
  return scanner.scan(data);
}
