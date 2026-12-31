#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import { verifyProtectedVercelDeployment } from "./lib/vercel-release.mjs";

function option(name) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value || value.startsWith("--")) throw new Error(`Missing --${name}.`);
  return value;
}

async function main() {
  const staging = process.argv.includes("--github-output");
  const deploymentUrl = option("deployment-url");
  if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(deploymentUrl)) {
    throw new Error("Expected an exact generated deployment origin.");
  }
  const result = await verifyProtectedVercelDeployment({
    deploymentUrl,
    expectedDeploymentId: staging ? undefined : option("deployment-id"),
    channel: option("channel"),
    version: option("version"),
    sourceSha: option("source-sha"),
    verificationKey: option("verification-key"),
    token: process.env.VERCEL_TOKEN,
    teamId: process.env.VERCEL_ORG_ID,
    projectId: process.env.VERCEL_PROJECT_ID,
  });
  if (staging) {
    appendFileSync(option("github-output"), `deployment_url=${deploymentUrl}\ndeployment_id=${result.deploymentId}\n`, "utf8");
  }
  process.stdout.write(`Verified protected Vercel deployment ${result.deploymentId}.\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
