import process from "node:process";

import app from "./index.js";

const port = Number(process.env.PORT ?? "5000");

// ভুল PORT দিয়ে সার্ভার চালু হলে বিভ্রান্তিকর সফল বার্তা এড়াই।
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("Invalid PORT: expected an integer from 1 to 65535.\n");
  process.exitCode = 1;
} else {
  try {
    const server = app.listen(port, () => {
      process.stdout.write(`ProCare API listening on port ${port}.\n`);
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
