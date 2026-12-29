import { loadConfig } from "./config.js";
import { collectDiagnostics, formatReport } from "./diagnostics.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== "--json") || args.length > 1) {
    console.error("Usage: npm run doctor [-- --json]");
    process.exitCode = 2;
    return;
  }

  try {
    const report = await collectDiagnostics(loadConfig());
    console.log(args[0] === "--json" ? JSON.stringify(report, null, 2) : formatReport(report));
    if (report.summary.missing > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

await main();
