import test from "node:test";
import assert from "node:assert/strict";
import {
  inferCodeLang,
  tokenizeCodeLine,
  tokenizeCodeLines,
} from "./tokenizer.js";

test("inferCodeLang maps all supported languages", () => {
  assert.equal(inferCodeLang("src/main.rs"), "rust");
  assert.equal(inferCodeLang("src/app.ts"), "typescript");
  assert.equal(inferCodeLang("index.js"), "javascript");
  assert.equal(inferCodeLang("script.py"), "python");
  assert.equal(inferCodeLang("package.json"), "json");
  assert.equal(inferCodeLang("Cargo.toml"), "toml");
  assert.equal(inferCodeLang("paper.typ"), "typst");
  assert.equal(inferCodeLang("paper.tex"), "latex");
  assert.equal(inferCodeLang("README.md"), "markdown");
  assert.equal(inferCodeLang("run.sh"), "shell");
});

test("tokenizeCodeLine highlights syntax and preserves exact source text", () => {
  const cases: Array<[string, string]> = [
    ["rust", `pub fn area(&self) -> f64 { let s = "hi"; // comment 42`],
    ["typescript", `export const count: number = 10; // note`],
    ["javascript", `const msg = 'hello'; return true;`],
    ["python", `def calc(items: List[int]) -> None: # comment`],
    ["json", `{"enabled": true, "count": 123}`],
    ["toml", `name = 'feedback-ui' # config`],
    ["typst", `#set page(width: 100pt) // typst`],
    ["latex", `\\section{Intro} $E = mc^2$ % tex comment`],
    ["markdown", `Paragraph with \`code\` inline`],
    ["shell", `export TOKEN="abc" # shell`],
  ];

  for (const [lang, line] of cases) {
    const tokens = tokenizeCodeLine(line, lang);
    assert.equal(
      tokens.map((t) => t.text).join(""),
      line,
      `Reconstruction mismatch for ${lang}`
    );
    assert.ok(tokens.length > 1, `Expected multiple tokens for ${lang}`);
  }

  const mdHeading = tokenizeCodeLine("## Heading", "markdown");
  assert.deepEqual(mdHeading, [{ kind: "keyword", text: "## Heading" }]);

  const rustTokens = tokenizeCodeLine(`pub fn clamped(x: f64) -> Self {`, "rust");
  assert.ok(rustTokens.some((t) => t.kind === "keyword" && t.text === "pub"));
  assert.ok(rustTokens.some((t) => t.kind === "keyword" && t.text === "fn"));
  assert.ok(rustTokens.some((t) => t.kind === "type" && t.text === "f64"));
  assert.ok(rustTokens.some((t) => t.kind === "type" && t.text === "Self"));
});

test("tokenizeCodeLines tracks multi-line block comments", () => {
  const lines = [
    "/* start comment",
    "still inside comment let x = 1;",
    "end comment */ let y = 2;",
  ];
  const tokenized = tokenizeCodeLines(lines, "rust");
  assert.deepEqual(tokenized[0], [{ kind: "comment", text: lines[0]! }]);
  assert.deepEqual(tokenized[1], [{ kind: "comment", text: lines[1]! }]);
  assert.equal(tokenized[2]![0]!.kind, "comment");
  assert.equal(tokenized[2]![0]!.text, "end comment */");
  assert.ok(tokenized[2]!.some((t) => t.kind === "keyword" && t.text === "let"));
});
