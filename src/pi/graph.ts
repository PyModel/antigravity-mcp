import { posix } from "node:path";

export const declaration =
  /^\s*(?:(?:export|default|pub|async|static|private|public|protected|abstract|declare)\s+)*(?:function\*?|class|interface|type|def|fn|func|struct|enum|const|let|var)\s+([\w$]+)/;
const moduleFile = /\.(?:[cm]?[jt]sx?|py)$/i;
const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
const maxFiles = 1000;
const maxBytes = 8 * 1024 * 1024;

// Match only relative literals. Skip quoted strings and comments so a code
// example in a string does not create an edge in the graph.
function* pythonStatements(source: string) {
  let quote = "";
  for (const line of source.split("\n")) {
    let end = quote ? 0 : line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (ch === "\\") i++;
        else if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = "";
        }
      } else if (ch === "#") {
        end = Math.min(end, i);
        break;
      } else if (ch === "'" || ch === '"') {
        end = Math.min(end, i);
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      }
    }
    yield line.slice(0, end);
  }
}

function* modulePaths(name: string, source: string) {
  const parent = posix.dirname(name);
  if (name.endsWith(".py")) {
    for (const line of pythonStatements(source)) {
      const match = /^\s*(?:from\s+([.\w]+)\s+import\s+|import\s+)([^#]+)/.exec(line);
      if (!match) continue;
      const mod = match[1] ?? "";
      const dots = /^\.+/.exec(mod)?.[0].length ?? 0;
      if (dots > 64) continue;
      const base = dots ? posix.join(parent, "../".repeat(dots - 1)) : ".";
      const prefix = mod.slice(dots).replaceAll(".", "/");
      if (prefix) yield posix.join(base, prefix);
      for (const entry of match[2]!.split(",")) {
        const part = /^\s*\(?([\w.]+)/.exec(entry)?.[1];
        if (part) yield posix.join(base, prefix, part.replaceAll(".", "/"));
      }
    }
    return;
  }
  const syntax =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g;
  let loading = false;
  let previous = "";
  for (const [token] of source.matchAll(syntax)) {
    if (token.startsWith("//") || token.startsWith("/*")) continue;
    if (token === "import" || token === "require" || token === "from") {
      loading = previous !== ".";
    } else if (token !== "(") {
      if (loading && (token.startsWith("'") || token.startsWith('"'))) {
        const ref = token.slice(1, -1);
        if (
          (ref.startsWith("./") || ref.startsWith("../")) &&
          ref.length <= 1024 &&
          !ref.includes("\\")
        )
          yield posix.join(parent, ref);
      }
      loading = false;
    }
    previous = token;
  }
}

function resolveModule(files: Set<string>, name: string, base: string) {
  if (base.startsWith("../") || base === ".." || posix.isAbsolute(base)) return;
  const python = name.endsWith(".py");
  if (!python && files.has(base)) return base;
  const stem = python ? base : base.replace(/\.[cm]?jsx?$/, "");
  const stems = python ? [base, posix.join(base, "__init__")] : [stem, posix.join(base, "index")];
  for (const prefix of stems) {
    for (const ext of python ? [".py"] : extensions) {
      if (files.has(prefix + ext)) return prefix + ext;
    }
  }
}

function outline(file: string, data: Buffer) {
  const rows = [];
  for (const [line, raw] of data.toString().split("\n").entries()) {
    const name = declaration.exec(raw)?.[1];
    if (name) rows.push({ line: line + 1, name, indent: raw.length - raw.trimStart().length });
    if (rows.length === 200) break;
  }
  return JSON.stringify({ file, declarations: rows, partial: rows.length === 200 }, null, 2);
}

export async function projectGraph(
  action: string,
  file: string,
  names: string[],
  read: (name: string) => Promise<Buffer | undefined>,
  signal?: AbortSignal,
) {
  if (!file || file.length > 1024 || !names.includes(file) || /[\\\x00-\x1f\x7f]/.test(file))
    throw new Error("Supply an exact source file from the workspace listing.");
  const target = await read(file);
  if (!target || target.includes(0)) throw new Error("Cannot read this workspace source file.");
  if (action === "outline") return outline(file, target);
  if (!moduleFile.test(file)) throw new Error("Use a JavaScript, TypeScript or Python module.");
  const candidates = new Set(names.filter((name) => moduleFile.test(name)));
  const edges = new Map<string, Set<string>>();
  let attempted = 0;
  let bytes = 0;
  let count = 0;
  let partial = false;
  for (const name of new Set([file, ...candidates])) {
    if (name !== file && action === "dependencies") break;

    signal?.throwIfAborted();
    if (++attempted > maxFiles || bytes >= maxBytes) {
      partial = true;
      break;
    }
    const data = name === file ? target : await read(name);
    if (!data || data.includes(0) || data.length + bytes > maxBytes) {
      partial = true;
      continue;
    }
    bytes += data.length;
    for (const base of modulePaths(name, data.toString())) {
      if (++count > 10000) {
        partial = true;
        break;
      }
      const dependency = resolveModule(candidates, name, base);
      if (!dependency) continue;
      const key = action === "dependencies" ? name : dependency;
      const value = action === "dependencies" ? dependency : name;
      if (!edges.has(key)) edges.set(key, new Set());
      edges.get(key)!.add(value);
    }
    if (count > 10000) break;
  }
  const queue = [file];
  const found = new Set(queue);
  for (const current of queue) {
    signal?.throwIfAborted();
    if (current !== file && action !== "affected") break;
    for (const entry of edges.get(current) ?? []) {
      if (found.has(entry)) continue;
      if (action === "dependencies") {
        signal?.throwIfAborted();
        if (++attempted > maxFiles || bytes >= maxBytes) {
          partial = true;
          break;
        }
        const data = await read(entry);
        if (!data || data.includes(0) || bytes + data.length > maxBytes) {
          partial = true;
          continue;
        }
        bytes += data.length;
      }
      found.add(entry);
      queue.push(entry);
      if (queue.length > 100) {
        partial = true;
        break;
      }
    }
    if (queue.length > 100) break;
  }
  return JSON.stringify({ file, action, matches: queue.slice(1), partial }, null, 2);
}
