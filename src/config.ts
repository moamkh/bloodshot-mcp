import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DoctorConfig {
  readonly packageRoot: string;
  readonly engineRoot: string;
  readonly workspaceRoot: string;
  readonly bloodCc: string;
  readonly bloodCcSource: "environment" | "staged" | "standard" | "path";
  readonly clangCandidates: readonly string[];
}

export type OperatorEnvironment = Readonly<Record<string, string | undefined>>;

const defaultPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function operatorPath(
  env: OperatorEnvironment,
  name: "BLOODSHOT_ROOT" | "BLOODSHOT_WORKSPACE" | "BLOOD_CC",
): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    return undefined;
  }
  if (!path.isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path; received ${JSON.stringify(value)}`);
  }
  return path.normalize(value);
}

export function findOnPath(
  executable: string,
  env: OperatorEnvironment,
  excludedDirectories: readonly string[] = [],
): string | undefined {
  const excluded = new Set(
    excludedDirectories.map((directory) => path.resolve(directory).toLowerCase()),
  );
  for (const entry of (env.PATH ?? "").split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) {
      continue;
    }
    const directory = path.normalize(entry);
    if (excluded.has(path.resolve(directory).toLowerCase())) {
      continue;
    }
    const candidate = path.join(directory, executable);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function standardClangCandidates(env: OperatorEnvironment): string[] {
  const candidates = [
    path.join(env.ProgramFiles ?? "C:\\Program Files", "LLVM", "bin", "clang.exe"),
    path.join(
      env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      "LLVM",
      "bin",
      "clang.exe",
    ),
  ];
  for (const year of ["2026", "2022"]) {
    for (const edition of ["BuildTools", "Community", "Professional", "Enterprise"]) {
      for (const programFiles of [
        env.ProgramFiles ?? "C:\\Program Files",
        env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      ]) {
        candidates.push(
          path.join(
            programFiles,
            "Microsoft Visual Studio",
            year,
            edition,
            "VC",
            "Tools",
            "Llvm",
            "x64",
            "bin",
            "clang.exe",
          ),
        );
      }
    }
  }
  return [...new Set(candidates)];
}

export function loadConfig(
  env: OperatorEnvironment = process.env,
  packageRoot = defaultPackageRoot,
): DoctorConfig {
  const resolvedPackageRoot = path.resolve(packageRoot);
  const engineRoot = operatorPath(env, "BLOODSHOT_ROOT")
    ?? path.resolve(resolvedPackageRoot, "..", "engine");
  const workspaceRoot = operatorPath(env, "BLOODSHOT_WORKSPACE")
    ?? path.resolve(resolvedPackageRoot, "..", "workspace");
  const configuredClang = operatorPath(env, "BLOOD_CC");
  const stagedClang = path.resolve(resolvedPackageRoot, "..", "tools", "llvm", "bin", "clang.exe");
  const standardCandidates = standardClangCandidates(env);
  const clangCandidates = configuredClang
    ? [configuredClang]
    : [stagedClang, ...standardCandidates];
  const pathClang = configuredClang ? undefined : findOnPath("clang.exe", env);
  if (pathClang && !clangCandidates.includes(pathClang)) {
    clangCandidates.push(pathClang);
  }

  if (configuredClang) {
    return {
      packageRoot: resolvedPackageRoot,
      engineRoot,
      workspaceRoot,
      bloodCc: configuredClang,
      bloodCcSource: "environment",
      clangCandidates,
    };
  }

  const existingCandidate = clangCandidates.find((candidate) => existsSync(candidate));
  const bloodCcSource = existingCandidate === stagedClang
    ? "staged"
    : existingCandidate && standardCandidates.includes(existingCandidate)
      ? "standard"
      : existingCandidate
        ? "path"
        : "standard";
  return {
    packageRoot: resolvedPackageRoot,
    engineRoot,
    workspaceRoot,
    bloodCc: existingCandidate ?? standardCandidates[0] ?? stagedClang,
    bloodCcSource,
    clangCandidates,
  };
}
