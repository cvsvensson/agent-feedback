export type TokenKind =
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "punct"
  | "plain";

export interface CodeToken {
  kind: TokenKind;
  text: string;
}

type CanonicalLang =
  | "rust"
  | "typescript"
  | "javascript"
  | "python"
  | "json"
  | "toml"
  | "typst"
  | "latex"
  | "markdown"
  | "shell"
  | "plain";

interface LangGrammar {
  keywords: Set<string>;
  types: Set<string>;
  lineCommentPrefix: string | null;
  blockComments: boolean;
  singleQuotedStrings: boolean;
  backtickStrings: boolean;
  latexStyle: boolean;
  markdownStyle: boolean;
}

const LANG_ALIASES: Record<string, CanonicalLang> = {
  rust: "rust",
  rs: "rust",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  python: "python",
  py: "python",
  json: "json",
  jsonc: "json",
  toml: "toml",
  typst: "typst",
  typ: "typst",
  latex: "latex",
  tex: "latex",
  sty: "latex",
  cls: "latex",
  markdown: "markdown",
  md: "markdown",
  mdx: "markdown",
  qmd: "markdown",
  shell: "shell",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
};

const GRAMMARS: Record<CanonicalLang, LangGrammar> = {
  rust: {
    keywords: new Set([
      "as", "async", "await", "break", "const", "continue", "crate", "dyn",
      "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in",
      "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
      "self", "static", "struct", "super", "trait", "true", "type", "unsafe",
      "use", "where", "while",
    ]),
    types: new Set([
      "Self", "bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize",
      "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64", "String",
      "Vec", "Option", "Result", "BTreeMap", "BTreeSet", "HashMap", "HashSet",
      "Box", "Arc", "Rc", "Some", "None", "Ok", "Err",
    ]),
    lineCommentPrefix: "//",
    blockComments: true,
    singleQuotedStrings: false, // Rust `'a` lifetimes vs char `'x'` handled specially
    backtickStrings: false,
    latexStyle: false,
    markdownStyle: false,
  },
  typescript: {
    keywords: new Set([
      "as", "async", "await", "break", "case", "catch", "class", "const",
      "continue", "debugger", "default", "delete", "do", "else", "enum",
      "export", "extends", "false", "finally", "for", "from", "function",
      "if", "implements", "import", "in", "instanceof", "interface", "let",
      "new", "null", "of", "private", "protected", "public", "readonly",
      "return", "satisfies", "static", "super", "switch", "this", "throw",
      "true", "try", "type", "typeof", "undefined", "var", "void", "while",
      "yield",
    ]),
    types: new Set([
      "string", "number", "boolean", "symbol", "bigint", "unknown", "never",
      "any", "object", "Array", "Map", "Set", "Promise", "Record", "Readonly",
      "Partial", "Pick", "Omit", "HTMLElement", "Uint8Array",
    ]),
    lineCommentPrefix: "//",
    blockComments: true,
    singleQuotedStrings: true,
    backtickStrings: true,
    latexStyle: false,
    markdownStyle: false,
  },
  javascript: {
    keywords: new Set([
      "async", "await", "break", "case", "catch", "class", "const", "continue",
      "debugger", "default", "delete", "do", "else", "export", "extends",
      "false", "finally", "for", "from", "function", "if", "import", "in",
      "instanceof", "let", "new", "null", "of", "return", "static", "super",
      "switch", "this", "throw", "true", "try", "typeof", "undefined", "var",
      "void", "while", "yield",
    ]),
    types: new Set(["Array", "Map", "Set", "Promise", "Object", "JSON", "Math"]),
    lineCommentPrefix: "//",
    blockComments: true,
    singleQuotedStrings: true,
    backtickStrings: true,
    latexStyle: false,
    markdownStyle: false,
  },
  python: {
    keywords: new Set([
      "False", "None", "True", "and", "as", "assert", "async", "await", "break",
      "class", "continue", "def", "del", "elif", "else", "except", "finally",
      "for", "from", "global", "if", "import", "in", "is", "lambda", "match",
      "case", "nonlocal", "not", "or", "pass", "raise", "return", "try",
      "while", "with", "yield",
    ]),
    types: new Set([
      "int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple",
      "Iterable", "List", "Tuple", "Dict", "Optional", "Union", "Any",
      "dataclass",
    ]),
    lineCommentPrefix: "#",
    blockComments: false,
    singleQuotedStrings: true,
    backtickStrings: false,
    latexStyle: false,
    markdownStyle: false,
  },
  json: {
    keywords: new Set(["true", "false", "null"]),
    types: new Set(),
    lineCommentPrefix: null,
    blockComments: false,
    singleQuotedStrings: false,
    backtickStrings: false,
    latexStyle: false,
    markdownStyle: false,
  },
  toml: {
    keywords: new Set(["true", "false"]),
    types: new Set(),
    lineCommentPrefix: "#",
    blockComments: false,
    singleQuotedStrings: true,
    backtickStrings: false,
    latexStyle: false,
    markdownStyle: false,
  },
  typst: {
    keywords: new Set([
      "let", "set", "show", "if", "else", "for", "in", "while", "break",
      "continue", "return", "import", "include", "as", "and", "or", "not",
      "true", "false", "none", "auto",
    ]),
    types: new Set([
      "int", "float", "str", "bool", "array", "dict", "content", "length",
      "figure", "heading", "text", "par", "table", "grid", "block",
    ]),
    lineCommentPrefix: "//",
    blockComments: true,
    singleQuotedStrings: false,
    backtickStrings: true,
    latexStyle: false,
    markdownStyle: false,
  },
  latex: {
    keywords: new Set(),
    types: new Set(),
    lineCommentPrefix: "%",
    blockComments: false,
    singleQuotedStrings: false,
    backtickStrings: false,
    latexStyle: true,
    markdownStyle: false,
  },
  markdown: {
    keywords: new Set(),
    types: new Set(),
    lineCommentPrefix: null,
    blockComments: false,
    singleQuotedStrings: false,
    backtickStrings: true,
    latexStyle: false,
    markdownStyle: true,
  },
  shell: {
    keywords: new Set([
      "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
      "until", "case", "esac", "function", "return", "exit", "export", "local",
      "readonly", "set", "unset", "true", "false",
    ]),
    types: new Set(["echo", "printf", "cd", "pwd", "ls", "cat", "git", "cargo", "npm"]),
    lineCommentPrefix: "#",
    blockComments: false,
    singleQuotedStrings: true,
    backtickStrings: true,
    latexStyle: false,
    markdownStyle: false,
  },
  plain: {
    keywords: new Set(),
    types: new Set(),
    lineCommentPrefix: null,
    blockComments: false,
    singleQuotedStrings: false,
    backtickStrings: false,
    latexStyle: false,
    markdownStyle: false,
  },
};

export function normalizeCodeLang(lang?: string): CanonicalLang {
  if (!lang) return "plain";
  const key = lang.trim().toLowerCase();
  return LANG_ALIASES[key] ?? "plain";
}

export function inferCodeLang(filePath: string): string {
  const fileName = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (fileName === "dockerfile" || fileName === "makefile") {
    return "shell";
  }
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return "plain";
  const ext = fileName.slice(dot + 1);
  return LANG_ALIASES[ext] ?? "plain";
}

function pushToken(tokens: CodeToken[], kind: TokenKind, text: string): void {
  if (text.length === 0) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === kind) {
    prev.text += text;
  } else {
    tokens.push({ kind, text });
  }
}

function scanQuotedString(
  line: string,
  start: number,
  quote: string,
  allowEscapes: boolean
): number {
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (allowEscapes && ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return line.length;
}

function tokenizeLineWithState(
  line: string,
  lang: CanonicalLang,
  inBlockComment: boolean
): { tokens: CodeToken[]; inBlockComment: boolean } {
  const grammar = GRAMMARS[lang];
  const tokens: CodeToken[] = [];
  let i = 0;

  if (inBlockComment) {
    const closeIdx = line.indexOf("*/");
    if (closeIdx < 0) {
      pushToken(tokens, "comment", line);
      return { tokens, inBlockComment: true };
    }
    pushToken(tokens, "comment", line.slice(0, closeIdx + 2));
    i = closeIdx + 2;
    inBlockComment = false;
  }

  // Markdown line-level highlighting
  if (grammar.markdownStyle) {
    if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) {
      pushToken(tokens, "keyword", line);
      return { tokens, inBlockComment: false };
    }
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      pushToken(tokens, "type", line);
      return { tokens, inBlockComment: false };
    }
    if (/^\s{0,3}>/.test(line)) {
      pushToken(tokens, "comment", line);
      return { tokens, inBlockComment: false };
    }
  }

  while (i < line.length) {
    // Line comment
    if (
      grammar.lineCommentPrefix &&
      line.startsWith(grammar.lineCommentPrefix, i)
    ) {
      pushToken(tokens, "comment", line.slice(i));
      break;
    }

    // Block comment /* ... */
    if (grammar.blockComments && line.startsWith("/*", i)) {
      const closeIdx = line.indexOf("*/", i + 2);
      if (closeIdx < 0) {
        pushToken(tokens, "comment", line.slice(i));
        inBlockComment = true;
        break;
      }
      pushToken(tokens, "comment", line.slice(i, closeIdx + 2));
      i = closeIdx + 2;
      continue;
    }

    const ch = line[i]!;

    // LaTeX commands (`\section`, `\frac`) & math `$...$`
    if (grammar.latexStyle) {
      if (ch === "\\" && i + 1 < line.length) {
        let j = i + 1;
        if (/[A-Za-z@]/.test(line[j]!)) {
          while (j < line.length && /[A-Za-z@*]/.test(line[j]!)) {
            j += 1;
          }
        } else {
          j += 1;
        }
        pushToken(tokens, "keyword", line.slice(i, j));
        i = j;
        continue;
      }
      if (ch === "$") {
        pushToken(tokens, "type", "$");
        i += 1;
        continue;
      }
    }

    // Double-quoted strings
    if (ch === '"') {
      const end = scanQuotedString(line, i, '"', true);
      pushToken(tokens, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // Single-quoted strings or Rust char literals (without breaking Rust `'a` lifetimes)
    if (ch === "'") {
      if (lang === "rust") {
        // Rust char literal `'x'` or `'\n'` vs lifetime `'static`
        const charLitMatch = /^'(?:\\.|[^'\\])'/.exec(line.slice(i));
        if (charLitMatch) {
          pushToken(tokens, "string", charLitMatch[0]);
          i += charLitMatch[0].length;
          continue;
        }
        const lifetimeMatch = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
        if (lifetimeMatch) {
          pushToken(tokens, "type", lifetimeMatch[0]);
          i += lifetimeMatch[0].length;
          continue;
        }
      } else if (grammar.singleQuotedStrings) {
        const end = scanQuotedString(line, i, "'", lang !== "toml");
        pushToken(tokens, "string", line.slice(i, end));
        i = end;
        continue;
      }
    }

    // Backtick strings / inline code
    if (ch === "`" && grammar.backtickStrings) {
      const end = scanQuotedString(line, i, "`", lang !== "markdown");
      pushToken(tokens, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // Typst `#ident` markup/code directives
    if (lang === "typst" && ch === "#" && i + 1 < line.length && /[A-Za-z_]/.test(line[i + 1]!)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_-]/.test(line[j]!)) {
        j += 1;
      }
      pushToken(tokens, "keyword", line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (
      /[0-9]/.test(ch) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!))
    ) {
      const numMatch =
        /^(?:0[xXoObB][0-9A-Fa-f_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))?)/.exec(
          line.slice(i)
        );
      if (numMatch) {
        pushToken(tokens, "number", numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    // Identifiers, keywords & PascalCase/builtin types
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_]/.test(line[j]!)) {
        j += 1;
      }
      const word = line.slice(i, j);
      if (grammar.keywords.has(word)) {
        pushToken(tokens, "keyword", word);
      } else if (
        grammar.types.has(word) ||
        (word.length > 1 && /^[A-Z][A-Za-z0-9]*$/.test(word) && /[a-z]/.test(word))
      ) {
        pushToken(tokens, "type", word);
      } else if (lang === "rust" && line[j] === "!") {
        // Rust macro invocation like `debug_assert!`
        pushToken(tokens, "type", `${word}!`);
        j += 1;
      } else {
        pushToken(tokens, "plain", word);
      }
      i = j;
      continue;
    }

    // Punctuation
    if (/[{}()[\].,:;+\-*/%=!<>&|^~?@#]/.test(ch)) {
      pushToken(tokens, "punct", ch);
      i += 1;
      continue;
    }

    // Whitespace & other characters
    let j = i + 1;
    while (
      j < line.length &&
      !/[A-Za-z0-9_"'`\\{}()[\].,:;+\-*/%=!<>&|^~?@#$]/.test(line[j]!)
    ) {
      j += 1;
    }
    pushToken(tokens, "plain", line.slice(i, j));
    i = j;
  }

  return { tokens, inBlockComment };
}

/**
 * Lightweight zero-dependency single-line lexical tokenizer.
 * Guarantees concatenated token texts always reconstruct `line` verbatim.
 */
export function tokenizeCodeLine(line: string, lang?: string): CodeToken[] {
  const canonical = normalizeCodeLang(lang);
  return tokenizeLineWithState(line, canonical, false).tokens;
}

/**
 * Tokenizes multiple code lines while tracking multi-line block comments.
 */
export function tokenizeCodeLines(
  lines: readonly string[],
  lang?: string
): CodeToken[][] {
  const canonical = normalizeCodeLang(lang);
  let inBlockComment = false;
  return lines.map((line) => {
    const res = tokenizeLineWithState(line, canonical, inBlockComment);
    inBlockComment = res.inBlockComment;
    return res.tokens;
  });
}
