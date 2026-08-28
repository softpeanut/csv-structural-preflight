#!/usr/bin/env node
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";

const MAX_BYTES = 10 * 1024 * 1024;

class PublicError extends Error {}

export function detectEncoding(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: "UTF-8 BOM", offset: 3, supported: true };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: "UTF-16 LE", offset: 2, supported: false };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: "UTF-16 BE", offset: 2, supported: false };
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { encoding: "UTF-8 (no BOM)", offset: 0, supported: true };
  } catch {
    return { encoding: "Unknown / not valid UTF-8", offset: 0, supported: false };
  }
}

export function parseCsv(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let state = "field_start";
  let rowNumber = 1;

  const finishField = () => {
    row.push(field);
    field = "";
    state = "field_start";
  };
  const finishRow = () => {
    finishField();
    rows.push(row);
    row = [];
    rowNumber++;
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (state === "quoted") {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        state = "after_quote";
      } else {
        field += char;
      }
      continue;
    }

    if (state === "after_quote") {
      if (char === delimiter) finishField();
      else if (char === "\n") finishRow();
      else if (char !== "\r") {
        return { rows, error: `Unexpected character after a closing quote at row ${rowNumber}` };
      }
      continue;
    }

    if (char === delimiter) finishField();
    else if (char === "\n") finishRow();
    else if (char === "\r") continue;
    else if (char === '"') {
      if (state !== "field_start") {
        return { rows, error: `Unexpected quote in an unquoted field at row ${rowNumber}` };
      }
      state = "quoted";
    } else {
      field += char;
      state = "unquoted";
    }
  }

  if (state === "quoted") return { rows, error: `Unclosed quoted field at row ${rowNumber}` };
  if (field !== "" || row.length > 0 || state === "after_quote") finishRow();
  return { rows, error: null };
}

export function guessDelimiter(text) {
  const candidates = [",", "\t", ";", "|"];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean).slice(0, 20);
  let best = { delimiter: ",", score: -1 };
  for (const delimiter of candidates) {
    const widths = lines.map(line => parseCsv(line, delimiter).rows[0]?.length ?? 0);
    const common = widths.reduce((map, width) => map.set(width, (map.get(width) || 0) + 1), new Map());
    const [width, frequency] = [...common].sort((left, right) => right[1] - left[1])[0] || [1, 0];
    const score = width > 1 ? frequency * 100 + width : 0;
    if (score > best.score) best = { delimiter, score };
  }
  return best.delimiter;
}

export function analyze(text, delimiter = guessDelimiter(text)) {
  const parsed = parseCsv(text.replace(/^\uFEFF/, ""), delimiter);
  const issues = [];
  if (parsed.error) issues.push({ type: "parse", row: null, detail: parsed.error });
  if (!parsed.rows.length) {
    return { rows: [], cleanRows: [], issues: [{ type: "empty", row: null, detail: "No rows found" }] };
  }

  const [headers, ...data] = parsed.rows;
  const seenHeaders = new Map();
  headers.forEach((header, index) => {
    const key = header.trim();
    if (!key) {
      issues.push({ type: "empty_header", row: 1, detail: `Column ${index + 1} has an empty header` });
    }
    if (key && seenHeaders.has(key)) {
      issues.push({
        type: "duplicate_header",
        row: 1,
        detail: `Column ${index + 1} duplicates column ${seenHeaders.get(key) + 1}`,
      });
    }
    if (key && !seenHeaders.has(key)) seenHeaders.set(key, index);
  });

  const seenRows = new Map();
  data.forEach((rowValues, index) => {
    const number = index + 2;
    if (rowValues.length !== headers.length) {
      issues.push({
        type: "column_count",
        row: number,
        detail: `Expected ${headers.length} columns, found ${rowValues.length}`,
      });
    }
    const key = JSON.stringify(rowValues);
    if (seenRows.has(key)) {
      issues.push({ type: "duplicate_row", row: number, detail: `Duplicates row ${seenRows.get(key)}` });
    } else {
      seenRows.set(key, number);
    }
  });

  const cleanHeaders = headers
    .map((value, index) => value.trim() || `column_${index + 1}`)
    .map((value, index, all) => {
      const prior = all.slice(0, index).filter(item => item === value).length;
      return prior ? `${value}_${prior + 1}` : value;
    });
  return { rows: parsed.rows, cleanRows: [cleanHeaders, ...data.map(rowValues => [...rowValues])], issues };
}

export function serializeCsv(rows, delimiter = ",") {
  return rows.map(row => row.map(value => {
    const text = String(value ?? "");
    return /["\r\n]/.test(text) || text.includes(delimiter) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(delimiter)).join("\r\n") + "\r\n";
}

function defaultPaths(input) {
  const absolute = resolve(input);
  const stem = basename(absolute, extname(absolute)) || "csv-preflight";
  return {
    output: join(dirname(absolute), `${stem}.normalized.csv`),
    report: join(dirname(absolute), `${stem}.issues.csv`),
  };
}

export function parseArgs(argv) {
  const config = { input: "", output: "", report: "" };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--output") {
      const next = argv[++index];
      if (!next || next.startsWith("-")) throw new PublicError("--output needs a path");
      config.output = next;
    } else if (value === "--report") {
      const next = argv[++index];
      if (!next || next.startsWith("-")) throw new PublicError("--report needs a path");
      config.report = next;
    } else if (value === "--help" || value === "-h") {
      config.help = true;
    } else if (value.startsWith("-")) {
      throw new PublicError("Unknown option");
    } else if (config.input) {
      throw new PublicError("Exactly one input file is supported");
    } else {
      config.input = value;
    }
  }
  if (config.help) return config;
  if (!config.input) throw new PublicError("Choose one CSV input file");
  const defaults = defaultPaths(config.input);
  config.output = resolve(config.output || defaults.output);
  config.report = resolve(config.report || defaults.report);
  config.input = resolve(config.input);
  if (new Set([config.input, config.output, config.report]).size !== 3) {
    throw new PublicError("Input, normalized output, and report paths must be different");
  }
  return config;
}

export function helpText() {
  return [
    "CSV Structural Preflight (Node.js 20+)",
    "Usage: node cli.mjs input.csv [--output normalized.csv] [--report issues.csv]",
    "Exit 0: clean; exit 1: findings or rejected input; exit 2: invocation/runtime error.",
    "One generic UTF-8 file per run. Existing outputs are never overwritten.",
  ].join("\n");
}

function reportBytes(issues) {
  const rows = [["type", "row", "detail"], ...issues.map(issue => [issue.type, issue.row ?? "", issue.detail])];
  return new TextEncoder().encode(`\uFEFF${serializeCsv(rows)}`);
}

function publicMessage(error) {
  if (error instanceof PublicError) return error.message;
  return "A file operation failed; remove any partial outputs and check paths and permissions";
}

export function runCli(argv, io = {}) {
  const inputInfo = io.inputInfo || (file => statSync(file));
  const readFile = io.readFile || (file => new Uint8Array(readFileSync(file)));
  const outputExists = io.outputExists || existsSync;
  const writeFile = io.writeFile || ((file, bytes) => writeFileSync(file, bytes, { flag: "wx", mode: 0o600 }));
  const stdout = io.stdout || (message => process.stdout.write(`${message}\n`));
  const stderr = io.stderr || (message => process.stderr.write(`${message}\n`));

  try {
    const config = parseArgs(argv);
    if (config.help) {
      stdout(helpText());
      return 0;
    }

    const info = inputInfo(config.input);
    if (!info.isFile()) throw new PublicError("Input must be a regular file");
    if (info.size > MAX_BYTES) throw new PublicError("Input must be 10 MiB or less");
    const bytes = readFile(config.input);
    if (!(bytes instanceof Uint8Array)) throw new PublicError("Input reader returned an invalid value");
    if (bytes.length > MAX_BYTES) throw new PublicError("Input must be 10 MiB or less");

    const detected = detectEncoding(bytes);
    let issues;
    let normalized = null;
    if (!detected.supported) {
      issues = [{ type: "encoding", row: null, detail: `${detected.encoding} is not supported; export as UTF-8` }];
    } else {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(detected.offset));
      const result = analyze(text);
      issues = result.issues;
      if (!issues.some(issue => issue.type === "parse" || issue.type === "empty")) {
        normalized = new TextEncoder().encode(`\uFEFF${serializeCsv(result.cleanRows)}`);
      }
    }

    const targets = normalized ? [config.report, config.output] : [config.report];
    if (targets.some(outputExists)) throw new PublicError("Refusing to overwrite an existing output");

    writeFile(config.report, reportBytes(issues));
    if (normalized) writeFile(config.output, normalized);
    stdout(normalized ? "Normalized output written" : "Normalized output withheld because the input was rejected");
    stdout(`Issue report written (${issues.length} finding(s))`);
    return issues.length ? 1 : 0;
  } catch (error) {
    stderr(`CSV Structural Preflight: ${publicMessage(error)}`);
    return 2;
  }
}

export function isMain(metaUrl, argvPath, realpath = realpathSync) {
  if (!argvPath) return false;
  try {
    return realpath(fileURLToPath(metaUrl)) === realpath(argvPath);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
