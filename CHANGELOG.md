# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.0.7] - 2027-01-01

### Added

- Added a Spanish README (`README_ES.md`) and linked it from every README's language links.
- Added a CLI walkthrough video (`docs/protocol-analyze-cli-explained.mp4`) and a Demo section in the READMEs.
- Added an Installation section (`npm install -g protocol-analyze-cli`) to the READMEs.

### Changed

- Restructured the READMEs: merged Build into Development with descriptions, moved it after Usage, and moved the publishing steps to `docs/publishing.md`.
- Prepared the 0.0.7 package version.

## [0.0.6] - 2026-12-31

### Added

- Added a Simplified Chinese README (`README_ZH.md`) and language links in each README.

### Changed

- Updated the design documentation to describe the current module layout.
- Updated `docs/update-package.md` to match the actual `env clean` behavior (profile-scoped cleanup removes all caches for that profile, including the current version).
- Aligned the `--version` help output.
- Prepared the 0.0.6 package version.

### Removed

- Removed the `test-protocol` sample protocol fixtures from the repository.

### Fixed

- `env setup` and `env status` now reject clean-only options (`--profile`, `--yes`) instead of silently ignoring them.
- `env clean` no longer removes active lock files or reclaim locks owned by a live process.
- `uv` detection now respects the custom `env` (`PATH` and `PROTOCOL_ANALYZE_UV_PATH`) passed to analyzer provisioning.
- Analyzer readiness checks now require the venv Python to be executable, not merely present.
- Signal exit codes are resolved portably and reported correctly when a child process is terminated by a signal.

## [0.0.5] - 2026-12-29

### Added

- Added a CLI-to-analyzer version compatibility table to the READMEs.
- Documented the runtime parameters (`--rtp-values` and `--rtp-files`), including that their files are passed unchanged to the selected `opentrons` analyzer.
- Added a guide for updating pinned analyzer versions in `docs/update-package.md`.

### Changed

- Documented runtime parameter forwarding behavior in the design documentation.
- Added `CHANGELOG` to the allowed commit scopes in commitlint.
- Prepared the 0.0.5 package version.

## [0.0.4] - 2026-12-29

### Added

- Added `-v` as a short alias for `--version` and documented it in help output.

### Changed

- Split the CLI and provisioning implementation into focused modules under `src/cli/` and `src/provision/` without changing external behavior.
- Renamed `src/constatns.ts` to `src/constants.ts`.
- Prepared the 0.0.4 package version.

## [0.0.3] - 2026-12-29

### Added

- Added `paz` as a short alias for the `protocol-analyze` command, including help output and documentation.

### Changed

- Updated npm package keywords for Opentrons, OT-2, Flex, TypeScript, Python, CLI, and uv.
- Prepared the 0.0.3 package version.

## [0.0.2] - 2026-12-29

### Added

- TypeScript CLI (`protocol-analyze`) for analyzing Opentrons Python and JSON protocols with pinned analyzers (Flex: `opentrons==10.2.0`, OT-2: `opentrons==9.0.0`).
- Automatic per-profile analyzer environment provisioning with `uv`, OS cache directories, versioned profile directories, ready markers, lock files, stale lock recovery, and temporary build cleanup.
- `env setup`, `env status`, and `env clean` commands with profile selection, confirmation, and cleanup coordination.
- Interactive robot profile selection when `--robot-type` is omitted in a terminal; required flag in non-interactive environments.
- `--json-output` supporting explicit paths, `-` for stdout, and default `<input>.analysis.json` naming derived from a single input file.
- Overwrite protection with confirmation prompts, `--overwrite`, staged output files, atomic no-clobber publication, and cancellation exit status when `--check` is skipped.
- Python override options (`--flex-python`, `--ot2-python`) with executable validation and absolute path resolution that preserves symlinks.
- Analyzer execution with stdout/stderr separation, forwarded opentrons CLI options, temp-file handling for stdout JSON, exit code propagation, and SIGINT/SIGTERM forwarding.
- In-use leases and profile locking to protect analyzer environments and status probes from concurrent cleanup.
- English CLI messages for prompts, errors, warnings, and status output.
- Unit and integration-style tests with Vitest, including concurrent lock, lease, cancellation, and output-conflict scenarios.
- Oxlint/Oxfmt configuration and scripts, plus GitHub Actions CI for lint, format check, typecheck, tests, and build on Node 22/24.
- npm publish scripts (`publish:npm`, `prepublishOnly` build).
- Test protocol fixtures and cz-git/commitlint configuration.
- README documentation in English and Japanese and updated design documentation.

### Changed

- Unified JSON output to `--json-output`; removed `--human-json-output`.
- Replaced static robot type detection with explicit or interactive profile selection.
- Aligned the Node.js requirement with the test toolchain (`>=22.12`).

### Fixed

- Fixed stale lock reclamation and cleanup races so concurrent builds, cleanups, and analyzer runs cannot delete active environments or live locks.
- Fixed relative Python override resolution and protected output files from concurrent unauthorized overwrites.

## [0.0.1] - 2026-12-27

### Added

- Initial repository setup, CLI design document (`docs/analyze-cli.md`), project metadata, TypeScript configuration, and base scaffolding.
