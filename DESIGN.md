# CSV Structural Preflight — publication contract

## Work unit

Publish one dependency-free composite GitHub Action that checks one generic CSV without uploading
it. The public repository must contain no personal identity metadata, private path, credential, or
customer data. The Action may write only the two caller-selected output files and must not print
CSV content or absolute paths.

## Acceptance criteria

- One UTF-8 CSV up to 10 MiB is accepted; UTF-16 and invalid UTF-8 are rejected.
- Structural findings fail the step with exit 1; invocation or file-operation failures use exit 2.
- Existing outputs are never overwritten.
- Logs contain only outcome counts and generic errors, never CSV cells or absolute paths.
- The Action performs no network request and requires only the Node.js runtime already on the
  GitHub runner.
- Publication uses a fresh repository whose commits use only `softpeanut` and the GitHub noreply
  address.
- GitHub Marketplace publication remains a separate human gate because it requires accepting the
  Marketplace Developer Agreement and completing a 2FA-protected release flow.

## Proposed flow

```text
P1  receive input path and optional output paths              [action.yml]
P2  validate exactly one input and three distinct paths       [cli.mjs]
P3  CALL inspect the input file
P4    IF missing, unreadable, non-file, or over 10 MiB -> return exit 2 with a generic error
P5  CALL read input bytes
P6    IF read fails or file grew over 10 MiB -> return exit 2 with a generic error
P7  classify encoding
P8  IF UTF-16 or invalid UTF-8 -> create one encoding finding
P9  ELSE parse quoted CSV and inspect headers and row widths
P10   IF parse is structurally ambiguous -> withhold normalized output
P11 verify every intended output does not already exist
P12   IF any exists -> return exit 2 without writing
P13 WRITE issue report with finding types, row/column numbers, and no source values
P14   IF write fails -> return exit 2 and warn that a partial output may need removal
P15 IF parsing was not rejected -> WRITE normalized CSV
P16   IF write fails -> return exit 2 and warn that a partial output may need removal
P17 print only output status and finding count
P18 IF findings exist -> return exit 1
P19 ELSE return exit 0
P20 PUBLISH tested source to a fresh public GitHub repository
P21   IF CI, metadata scan, or live Action smoke fails -> do not tag or request Marketplace release
P22 stop before Marketplace publication pending human agreement/2FA approval
```

## Completeness check

Inputs, size, file type, encoding, output collision, and distinct-path validation are covered.
There is no authorization check because the Action operates only inside the caller's runner and
uses no token. Every file operation and publication side effect has a failure arm. Two output files
cannot be committed atomically; a write failure can leave one newly-created output, so the error is
explicit and the `wx` write mode still prevents replacement. Concurrent invocations using the same
paths race safely: one creates a file and the other fails rather than overwriting it.
