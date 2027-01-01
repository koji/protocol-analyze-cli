# Protocol Analyze CLI

English | [日本語](README_JA.md) | [简体中文](README_ZH.md) | [Español](README_ES.md)

A TypeScript CLI that analyzes Opentrons Python and JSON protocols with pinned Flex and OT-2 analyzers.

## Demo

https://github.com/user-attachments/assets/c61005bd-f604-4d5e-95df-d3a25e1039fb

## Current analyzer versions

| CLI package | Flex analyzer | OT-2 analyzer | Python |
|---|---|---|---|
| `protocol-analyze-cli@0.0.6` | `opentrons==10.2.0` | `opentrons==9.0.0` | 3.12 |

- The Python environment is created with `uv` on first use and stored in the OS cache directory
- After the first setup, it works offline

## Requirements

- Node.js 22.12 or later
- `uv` on `PATH`, or its executable specified with `PROTOCOL_ANALYZE_UV_PATH`

## Installation

```bash
npm install -g protocol-analyze-cli
```

This installs the `protocol-analyze` and `paz` commands.

## Usage

`paz` is a short alias for `protocol-analyze`; all examples below work with either command.

```bash
# Analyze a protocol and write the analysis JSON to stdout
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# When --robot-type is omitted in a terminal, choose ot2 or flex interactively
protocol-analyze analyze protocol.py --json-output -

# Write output to a file / validate with --check
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# Omit the output value to write next to the input file: protocol.analysis.json
protocol-analyze analyze protocol.py --robot-type flex --json-output

# Zip bundles and other inputs also use the selected analyzer
protocol-analyze analyze bundle.zip --robot-type flex --json-output -

# Use an existing Python environment
protocol-analyze analyze protocol.py --robot-type flex --flex-python /path/to/python --json-output -
```

### Subcommands

```bash
protocol-analyze env setup            # Pre-build both flex and ot2 environments
protocol-analyze env status           # Show cache status and python -c results
protocol-analyze env clean --yes      # Delete the whole analyzer cache
protocol-analyze env clean --profile ot2 --yes
```

### Main options

| Option | Description |
|---|---|
| `--json-output [path \| -]` | Machine-readable analysis JSON. With no value, writes `<input>.analysis.json` next to the input (`-` for stdout) |
| `--check` | Validate the analysis result |
| `--rtp-values <path>` / `--rtp-files <path>` | Forwarded to the Python CLI |
| `--log-output <path>` / `--log-level <level>` | Forwarded to the Python CLI |
| `--leaks` / `--leaks-debug` | Forwarded to the Python CLI |
| `--robot-type ot2\|flex` | Analyzer profile. Prompted in a terminal when omitted; required in non-interactive shells |
| `--flex-python <path>` / `--ot2-python <path>` | Use the specified Python executable |
| `--overwrite` | Overwrite existing output files without prompting |
| `--verbose` | Write wrapper diagnostics to stderr |

### Runtime parameters

`--rtp-values <path>` and `--rtp-files <path>` are accepted for both profiles and passed unchanged to `opentrons.cli analyze`. The wrapper does not parse or validate these files; their format and error behavior follow the selected `opentrons` version. Relative paths are resolved from the current working directory.

```bash
protocol-analyze analyze protocol.py --robot-type flex --rtp-values values.json --json-output -
```

Default output names can only be derived when there is a single file input. If an output file already exists, the CLI asks before overwriting in a terminal; in a non-interactive shell, pass `--overwrite` or choose another path.

Wrapper-specific errors (`uv` missing, environment build failure, missing `--robot-type` in a non-interactive shell, etc.) exit with code `2`. The analyzer's exit code is returned as-is.

## Development

To run from source, install dependencies and build:

```bash
pnpm install
pnpm build
```

The build compiles `src/` to `dist/cli.js`, which provides the `protocol-analyze` and `paz` commands.

Before a change, run the checks:

```bash
pnpm typecheck   # Type-check the source
pnpm test        # Run the tests
pnpm lint        # Lint with oxlint
pnpm fmt:check   # Check formatting with oxfmt
```

Publishing a release is described in [docs/publishing.md](docs/publishing.md).
