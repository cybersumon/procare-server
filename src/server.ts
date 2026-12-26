import process from "node:process";

import app from "./index.js";
import { getSmtpConfig } from "./config/env.js";
import { startMedicalDocumentCleanupScheduler } from "./lib/medical-cleanup-scheduler.js";
import { startReminderScheduler } from "./lib/reminder-scheduler.js";

const port = Number(process.env.PORT ?? "5000");

/**
 * Startup-এ SMTP অবস্থা স্পষ্টভাবে জানাই।
 * SMTP না থাকলে verification/reset email পাঠানো যায় না — এটা চুপচাপ এড়িয়ে যাওয়া উচিত নয়,
 * কারণ registration "কাজ করছে" মনে হলেও email যাবে না। কোনো secret print করি না।
 */
function reportSmtpStatus(): void {
  try {
    const smtp = getSmtpConfig();
    if (smtp) {
      process.stdout.write(`SMTP configured (host=${smtp.host}, from=${smtp.fromEmail}).\n`);
      return;
    }
    process.stderr.write(
      "SMTP is not configured: verification and password-reset emails cannot be delivered. " +
        "Set SMTP_HOST, SMTP_FROM_EMAIL, SMTP_USER and SMTP_PASSWORD to enable delivery.\n",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown SMTP configuration error";
    process.stderr.write(`SMTP configuration is invalid: ${message}\n`);
  }
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("Invalid PORT: expected an integer from 1 to 65535.\n");
  process.exitCode = 1;
} else {
  try {
    const server = app.listen(port, () => {
      process.stdout.write(`ProCare API listening on port ${port}.\n`);
      reportSmtpStatus();
      // Retryable storage cleanup — multi-instance safe, idempotent।
      startMedicalDocumentCleanupScheduler();
      // Upcoming appointment ও follow-up reminder — duplicate-safe (eventKey unique)।
      startReminderScheduler();
    });

    server.on("error", (error: Error) => {
      process.stderr.write(`ProCare API startup failed: ${error.message}\n`);
      process.exitCode = 1;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown startup error";
    process.stderr.write(`ProCare API startup failed: ${message}\n`);
    process.exitCode = 1;
  }
}
