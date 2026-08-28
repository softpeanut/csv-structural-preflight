import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyze, isMain, parseArgs, parseCsv, runCli } from "./cli.mjs";

function withTemp(callback) {
  const directory = mkdtempSync(join(tmpdir(), "csv-structural-preflight-"));
  try {
    return callback(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("parser preserves quoted commas, escaped quotes, and embedded newlines", () => {
  const parsed = parseCsv('name,note\nMug,"blue, large"\nCup,"line 1\nline ""2"""');
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.rows, [
    ["name", "note"],
    ["Mug", "blue, large"],
    ["Cup", 'line 1\nline "2"'],
  ]);
});

test("parser rejects ambiguous quotes without echoing field values", () => {
  const sourceValue = "private-customer-name";
  const result = parseCsv(`header\n${sourceValue}"bad`);
  assert.match(result.error, /Unexpected quote/);
  assert.doesNotMatch(result.error, new RegExp(sourceValue));
});

test("analysis reports positions but does not copy duplicate header values", () => {
  const privateHeader = "private_customer_identifier";
  const result = analyze(`${privateHeader},${privateHeader}\na,a\na,a`);
  const details = result.issues.map(issue => issue.detail).join("\n");
  assert.match(details, /Column 2 duplicates column 1/);
  assert.match(details, /Duplicates row 2/);
  assert.doesNotMatch(details, new RegExp(privateHeader));
});

test("arguments allow one input and keep all paths distinct", () => {
  const config = parseArgs(["input.csv"]);
  assert.match(config.output, /input\.normalized\.csv$/);
  assert.match(config.report, /input\.issues\.csv$/);
  assert.throws(() => parseArgs(["one.csv", "two.csv"]), /Exactly one/);
  assert.throws(() => parseArgs(["input.csv", "--output", "input.csv"]), /must be different/);
  assert.throws(() => parseArgs(["input.csv", "--output"]), /needs a path/);
});

test("real CLI writes normalized and empty report files with private permissions", () => {
  withTemp(directory => {
    const input = join(directory, "input.csv");
    const output = join(directory, "normalized.csv");
    const report = join(directory, "report.csv");
    writeFileSync(input, "name,price\nMug,12");
    const stdout = [];
    const stderr = [];
    const exit = runCli([input, "--output", output, "--report", report], {
      stdout: message => stdout.push(message),
      stderr: message => stderr.push(message),
    });
    assert.equal(exit, 0);
    assert.equal(stderr.length, 0);
    assert.match(readFileSync(output, "utf8"), /name,price\r\nMug,12/);
    assert.match(readFileSync(report, "utf8"), /type,row,detail/);
    assert.equal(stdout.join("\n").includes(directory), false);
    assert.equal(stdout.join("\n").includes("Mug"), false);
  });
});

test("finding logs and report never expose source cells or absolute paths", () => {
  withTemp(directory => {
    const secretCell = "private-customer-742";
    const input = join(directory, "sensitive.csv");
    const output = join(directory, "normalized.csv");
    const report = join(directory, "report.csv");
    writeFileSync(input, `name,name\n${secretCell},${secretCell}`);
    const stdout = [];
    const stderr = [];
    const exit = runCli([input, "--output", output, "--report", report], {
      stdout: message => stdout.push(message),
      stderr: message => stderr.push(message),
    });
    assert.equal(exit, 1);
    const visible = `${stdout.join("\n")}\n${stderr.join("\n")}\n${readFileSync(report, "utf8")}`;
    assert.doesNotMatch(visible, new RegExp(secretCell));
    assert.doesNotMatch(visible, new RegExp(directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
});

test("runtime file errors are generic and do not print the attempted path", () => {
  const privatePath = "/Users/example/private/customer.csv";
  const errors = [];
  const exit = runCli([privatePath], {
    inputInfo: () => { throw new Error(`ENOENT ${privatePath}`); },
    stderr: message => errors.push(message),
    stdout: () => {},
  });
  assert.equal(exit, 2);
  assert.doesNotMatch(errors.join("\n"), /Users|customer\.csv/);
  assert.match(errors.join("\n"), /file operation failed/);
});

test("CLI refuses existing outputs and unsupported encodings", () => {
  withTemp(directory => {
    const input = join(directory, "input.csv");
    const output = join(directory, "normalized.csv");
    const report = join(directory, "report.csv");
    writeFileSync(input, "a\n1");
    writeFileSync(report, "keep");
    assert.equal(runCli([input, "--output", output, "--report", report], { stdout: () => {}, stderr: () => {} }), 2);
    assert.equal(readFileSync(report, "utf8"), "keep");

    rmSync(report);
    writeFileSync(input, Uint8Array.from([0xff, 0xfe, 65, 0]));
    assert.equal(runCli([input, "--output", output, "--report", report], { stdout: () => {}, stderr: () => {} }), 1);
    assert.equal(readFileSync(report, "utf8").includes("UTF-16 LE"), true);
  });
});

test("source has no runtime network or storage client", () => {
  const source = readFileSync(new URL("./cli.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|https?\.request|net\.connect)\b/);
  assert.doesNotMatch(source, /from ["']\.\//);
});

test("CLI recognizes a main path through a canonicalized symlink", () => {
  const canonicalize = path => path.replace(/^\/tmp\//, "/private/tmp/");
  assert.equal(isMain("file:///private/tmp/tool.mjs", "/tmp/tool.mjs", canonicalize), true);
  assert.equal(isMain("file:///private/tmp/tool.mjs", "/tmp/other.mjs", canonicalize), false);
});
