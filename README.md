# Protocol Analyze CLI

A TypeScript CLI that analyzes Opentrons Python and JSON protocols with pinned Flex and OT-2 analyzers.

- Flex: `opentrons==10.2.0`
- OT-2: `opentrons==9.0.0`
- The Python environment is created with `uv` on first use and stored in the OS cache directory
- After the first setup, it works offline

## Requirements

- Node.js 22.12 or later
- `uv` on `PATH`, or its executable specified with `PROTOCOL_ANALYZE_UV_PATH`

## Build

```bash
pnpm install
pnpm build
```

The `protocol-analyze` command is emitted to `dist/cli.js`.

## Usage

```bash
# Analyze a protocol and write the analysis JSON to stdout
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# When --robot-type is omitted in a terminal, choose ot2 or flex interactively
protocol-analyze analyze protocol.py --json-output -

# Write output to a file / validate with --check
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# Omit the output value to write next to the input file:
# protocol.analysis.json (machine-readable) or protocol.human.json (pretty-printed)
protocol-analyze analyze protocol.py --robot-type flex --human-json-output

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
| `--human-json-output [path \| -]` | Same analysis result pretty-printed for humans (2-space indented JSON). With no value, writes `<input>.human.json` next to the input (`-` for stdout) |
| `--check` | Validate the analysis result |
| `--rtp-values <path>` / `--rtp-files <path>` | Forwarded to the Python CLI |
| `--log-output <path>` / `--log-level <level>` | Forwarded to the Python CLI |
| `--leaks` / `--leaks-debug` | Forwarded to the Python CLI |
| `--robot-type ot2\|flex` | Analyzer profile. Prompted in a terminal when omitted; required in non-interactive shells |
| `--flex-python <path>` / `--ot2-python <path>` | Use the specified Python executable |
| `--overwrite` | Overwrite existing output files without prompting |
| `--verbose` | Write wrapper diagnostics to stderr |

Default output names can only be derived when there is a single file input. If an output file already exists, the CLI asks before overwriting in a terminal; in a non-interactive shell, pass `--overwrite` or choose another path.

Wrapper-specific errors (`uv` missing, environment build failure, missing `--robot-type` in a non-interactive shell, etc.) exit with code `2`. The analyzer's exit code is returned as-is.

## Development

```bash
pnpm typecheck
pnpm test
pnpm lint
pnpm fmt:check
```

## Publishing

```bash
npm login
pnpm publish:npm
```

`prepublishOnly` builds `dist/` before packing. Update `version` in `package.json` before publishing a new release.
