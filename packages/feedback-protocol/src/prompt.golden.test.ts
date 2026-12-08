// The clipboard prompts for the demo threads, against fixtures/golden/prompts.txt. The input,
// fixtures/golden/prompt-input.json, is written and drift-checked by the Rust golden test
// (crates/agent-feedback/tests/agent_view.rs). AGENT_FEEDBACK_BLESS=1 rewrites the expectation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { FeedbackDetail } from "./generated/index.js";
import { formatMultiWorkspaceOpenPromptForAgent, formatThreadPromptForAgent } from "./prompt.ts";

const golden = new URL("../../../fixtures/golden/", import.meta.url);
const options = { workspaceName: "demo", workspaceRoot: "<workspace>" };

test("prompts for the demo threads match fixtures/golden/prompts.txt", () => {
  const details: FeedbackDetail[] = JSON.parse(
    readFileSync(new URL("prompt-input.json", golden), "utf8")
  );
  const open = details.filter((d) => d.item.status === "open");
  const sections = open.map(
    (d) => `=== ${d.item.id.slice(0, 8)}\n${formatThreadPromptForAgent(d, options)}`
  );
  sections.push(`=== all open\n${formatMultiWorkspaceOpenPromptForAgent([{ ...options, details: open }])}`);
  const actual = sections.join("\n\n") + "\n";

  const expectedUrl = new URL("prompts.txt", golden);
  if (process.env.AGENT_FEEDBACK_BLESS) {
    writeFileSync(expectedUrl, actual);
  }
  const expected = readFileSync(expectedUrl, "utf8").replace(/\r\n/g, "\n");
  assert.equal(actual, expected, "set AGENT_FEEDBACK_BLESS=1 to accept new output after reviewing it");
});
