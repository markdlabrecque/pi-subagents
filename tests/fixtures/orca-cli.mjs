#!/usr/bin/env node
// A native CLI boundary fixture, NOT an agent/terminal runner. Never contacts Orca.
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
let input = "";
for await (const chunk of process.stdin) input += chunk;
appendFileSync(process.env.ORCA_TEST_LOG, JSON.stringify({ args, input }) + "\n");
const reply = process.env.ORCA_TEST_REPLY ? JSON.parse(process.env.ORCA_TEST_REPLY) : { id: "request-boundary", ok: true, result: { state: "stop_unknown", processAction: "closed_agent_terminal" } };
process.stdout.write(JSON.stringify(reply));
process.exitCode = Number(process.env.ORCA_TEST_EXIT ?? 1);
