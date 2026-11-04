import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildRoot = resolve(packageRoot, ".build");
const distRoot = resolve(packageRoot, "dist");
const tsc = process.platform === "win32" ? "tsc.cmd" : "tsc";

function runTsc(config) {
  execFileSync(tsc, ["-p", config], {
    cwd: packageRoot,
    stdio: "inherit",
  });
}

function copyBuildOutput(source, destination) {
  if (!existsSync(source)) {
    throw new Error(`AgentLens build did not produce ${source}.`);
  }
  copyFileSync(source, destination);
}

rmSync(buildRoot, { recursive: true, force: true });
rmSync(distRoot, { recursive: true, force: true });

try {
  runTsc("tsconfig.esm.json");
  runTsc("tsconfig.cjs.json");
  mkdirSync(distRoot, { recursive: true });
  copyBuildOutput(resolve(buildRoot, "esm/index.js"), resolve(distRoot, "index.js"));
  copyBuildOutput(resolve(buildRoot, "cjs/index.js"), resolve(distRoot, "index.cjs"));
  copyBuildOutput(resolve(buildRoot, "types/index.d.ts"), resolve(distRoot, "index.d.ts"));
  copyBuildOutput(resolve(buildRoot, "esm/register.js"), resolve(distRoot, "register.js"));
  copyBuildOutput(resolve(buildRoot, "cjs/register.js"), resolve(distRoot, "register.cjs"));
  copyBuildOutput(resolve(buildRoot, "types/register.d.ts"), resolve(distRoot, "register.d.ts"));
  copyBuildOutput(resolve(buildRoot, "esm/provider-inference.js"), resolve(distRoot, "provider-inference.js"));
  copyBuildOutput(resolve(buildRoot, "cjs/provider-inference.js"), resolve(distRoot, "provider-inference.cjs"));
  copyBuildOutput(resolve(buildRoot, "types/provider-inference.d.ts"), resolve(distRoot, "provider-inference.d.ts"));
  copyBuildOutput(resolve(buildRoot, "esm/failover.js"), resolve(distRoot, "failover.js"));
  copyBuildOutput(resolve(buildRoot, "cjs/failover.js"), resolve(distRoot, "failover.cjs"));
  copyBuildOutput(resolve(buildRoot, "types/failover.d.ts"), resolve(distRoot, "failover.d.ts"));
  const commonJsEntry = resolve(distRoot, "index.cjs");
  writeFileSync(commonJsEntry, readFileSync(commonJsEntry, "utf8").replaceAll("./provider-inference.js", "./provider-inference.cjs").replaceAll("./failover.js", "./failover.cjs"));
  const commonJsRegister = resolve(distRoot, "register.cjs");
  writeFileSync(commonJsRegister, readFileSync(commonJsRegister, "utf8").replaceAll("./index.js", "./index.cjs"));
} finally {
  rmSync(buildRoot, { recursive: true, force: true });
}
