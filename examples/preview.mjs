import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const COMMON = { size: "640x360", fps: 24, scale: 1, trace: "cpu" };
const EXAMPLES = {
  rotor: {
    template: "precision",
    views: [{ label: "rotor", frames: ["f108"], spp: 8 }],
  },
  ceramic: {
    template: "celadon",
    views: [
      {
        label: "ceramic_left",
        frames: ["f23"],
        spp: 16,
        set: { lift: "200ms", key_width: 2.4, key_x: -2.2, glaze: 0.1 },
      },
      {
        label: "ceramic_right",
        frames: ["f23"],
        spp: 16,
        set: { lift: "200ms", key_width: 4.8, key_x: 2.2, glaze: 0.55 },
      },
    ],
  },
  relay: {
    template: "copper_relay",
    size: "960x540",
    views: [{ label: "relay", frames: ["f30", "f39"], spp: 16 }],
  },
};

function printHelp() {
  console.log(`Usage: node examples/preview.mjs [rotor|ceramic|relay] [optional_safe_new_project_name]

Create one new local project from its native sample, build it, verify the
exact preview settings, render PNG frames, and QA every PNG. No film edits,
final renders, or MP4 outputs are performed. The configured pinned engine
and an already-built dist/index.js are required.

Project names match ^[a-z][a-z0-9_]{0,39}$ and must not already exist.
Without a name, a unique name such as ceramic_a1b2c3d4 is generated.
Press Ctrl-C once to cancel the active job and close the MCP client.`);
}

function elapsed(milliseconds) {
  return `${(milliseconds / 1000).toFixed(1)}s`;
}

function describe(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function short(value) {
  const text = describe(value) ?? "No detail returned";
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

function resultSummary(job) {
  const verify = job.result?.verify;
  if (verify) {
    const frames = verify.frames ?? "?";
    const findings = verify.findings?.total ?? "?";
    return `Verify: ${frames} frames, ${findings} findings`;
  }
  const qa = job.result?.qa;
  if (qa) {
    const warnings = qa.picture?.warning_count ?? "?";
    return `QA: ${qa.passed ? "passed" : "failed"}, ${warnings} warnings`;
  }
  return undefined;
}

function failureDetail(job) {
  const firstDefect = job.result?.verify?.first_defect;
  if (firstDefect !== undefined && firstDefect !== null) {
    return `first_defect: ${short(firstDefect)}`;
  }
  return short(job.error ?? "Job failed");
}

class InterruptedError extends Error {}

async function run(example, projectName) {
  const definition = EXAMPLES[example];
  const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const packageRoot = fileURLToPath(new URL("../", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: packageRoot,
    env: { ...process.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "bloodshot-preview-tutorial", version: "1.0.0" });
  const startedAt = Date.now();
  const outputs = [];
  let activeJobId;
  let interrupted = false;
  let cancellation;
  let cancellationError;

  async function call(name, args, allowToolError = false) {
    const response = await client.callTool({ name, arguments: args });
    const text = response.content.find((item) => item.type === "text")?.text;
    if (typeof text !== "string") {
      throw new Error(`${name} returned no text result`);
    }
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      throw new Error(`${name} returned invalid JSON`);
    }
    if (response.isError && !allowToolError) {
      throw new Error(`${name}: ${describe(result.error ?? result)}`);
    }
    return result;
  }

  function cancelActiveJob() {
    if (!activeJobId) return Promise.resolve();
    cancellation ??= call("bloodshot_cancel_job", { jobId: activeJobId })
      .then((job) => {
        console.error(`Cancellation requested: ${job.jobId} (${job.status})`);
      })
      .catch((error) => {
        cancellationError = error;
        console.error(`Cancellation failed: ${error.message}`);
      });
    return cancellation;
  }

  function onInterrupt() {
    if (interrupted) {
      console.error("Interrupt already requested; waiting for cancellation and cleanup.");
      return;
    }
    interrupted = true;
    console.error(activeJobId
      ? `Ctrl-C received; cancelling job ${activeJobId}.`
      : "Ctrl-C received; closing after the current MCP request.");
    void cancelActiveJob();
  }

  function throwIfInterrupted() {
    if (interrupted) throw new InterruptedError("Interrupted before starting the next job.");
  }

  async function runJob(label, tool, args) {
    throwIfInterrupted();
    const submission = await call(tool, args);
    if (typeof submission.jobId !== "string") {
      throw new Error(`${tool} returned no jobId`);
    }
    activeJobId = submission.jobId;
    cancellation = undefined;
    cancellationError = undefined;
    console.log(`\n${label}: job ${activeJobId}`);
    let lastProgress = "";
    try {
      while (true) {
        if (interrupted) {
          await cancelActiveJob();
          if (cancellationError) throw cancellationError;
        }
        const job = await call("bloodshot_job_status", { jobId: activeJobId }, true);
        const percent = job.progress?.percent === undefined ? "" : ` ${job.progress.percent}%`;
        const message = job.progress?.message ?? "No progress message";
        const progress = `${job.status}: ${message}${percent}`;
        if (!/^\s*[\[{]/.test(message) && progress !== lastProgress) {
          console.log(progress);
          lastProgress = progress;
        }
        if (["succeeded", "failed", "cancelled"].includes(job.status)) {
          console.log(`${label}: ${job.status} in ${elapsed(job.elapsedMs)}`);
          const summary = resultSummary(job);
          if (summary) console.log(summary);
          if (job.status === "failed") {
            throw new Error(`${label} failed: ${failureDetail(job)}`);
          }
          if (job.status === "cancelled" || interrupted) {
            throw new InterruptedError(`${label} was cancelled.`);
          }
          return job;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } finally {
      activeJobId = undefined;
    }
  }

  process.on("SIGINT", onInterrupt);
  try {
    await client.connect(transport);
    const project = await call("bloodshot_create_project", {
      name: projectName,
      template: definition.template,
    });
    if (!/^[0-9a-f]{64}$/.test(project.sha256)) {
      throw new Error("Project creation returned an invalid SHA-256");
    }
    console.log(`Project: ${projectName}`);
    console.log(`Template: ${definition.template}`);
    console.log(`Project SHA-256: ${project.sha256}`);
    const revision = { project: projectName, sha256: project.sha256 };

    throwIfInterrupted();
    await runJob("Build", "bloodshot_build_film", revision);

    for (const view of definition.views) {
      const settings = {
        ...COMMON,
        size: definition.size ?? COMMON.size,
        spp: view.spp,
        ...(view.set ? { set: view.set } : {}),
      };
      await runJob(
        `Verify ${view.label}`,
        "bloodshot_verify_film",
        { ...revision, ...settings },
      );
      const preview = await runJob(
        `Preview ${view.label}`,
        "bloodshot_render_preview",
        { ...revision, ...settings, frames: view.frames, output: `${view.label}.png` },
      );
      for (const outputPath of preview.outputPaths) {
        outputs.push(outputPath);
        console.log(`PNG: ${outputPath}`);
        const output = `previews/${path.basename(outputPath)}`;
        await runJob(`QA ${output}`, "bloodshot_qa", { ...revision, output });
      }
    }

    throwIfInterrupted();
    console.log(`\nProject: ${projectName}`);
    console.log(`Project SHA-256: ${project.sha256}`);
    console.log(`Total elapsed: ${elapsed(Date.now() - startedAt)}`);
    console.log("PNG outputs:");
    for (const output of outputs) console.log(`  ${output}`);
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    await client.close();
  }
}

const [example, requestedName, ...extra] = process.argv.slice(2);
if (example === undefined) {
  printHelp();
} else if (!Object.hasOwn(EXAMPLES, example) || extra.length > 0
  || (requestedName !== undefined && !/^[a-z][a-z0-9_]{0,39}$/.test(requestedName))) {
  console.error("Invalid example, project name, or argument count.\n");
  printHelp();
  process.exitCode = 2;
} else {
  const projectName = requestedName ?? `${example}_${randomBytes(4).toString("hex")}`;
  try {
    await run(example, projectName);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof InterruptedError ? 130 : 1;
  }
}
