export const HELP_TEXT = `Usage: protocol-analyze <command> [options]
       paz <command> [options]

Commands:
  analyze <files...>   Analyze protocols (default)
  env setup            Build both flex and ot2 analyzer environments
  env status           Show cache status and python check results
  env clean            Delete analyzer cache

Analyze options:
  --json-output [path | -]        Write machine-readable JSON (default: <input>.analysis.json)
  --check                         Validate the analysis result
  --rtp-values <path>             Forwarded to the Python CLI
  --rtp-files <path>              Forwarded to the Python CLI
  --log-output <path>             Forwarded to the Python CLI
  --log-level <level>             Forwarded to the Python CLI
  --leaks, --leaks-debug          Forwarded to the Python CLI
  --robot-type ot2|flex           Analyzer profile (prompted when omitted)
  --flex-python <path>            Use the specified Python for flex
  --ot2-python <path>             Use the specified Python for ot2
  --overwrite                     Overwrite existing output files without prompting
  --verbose                       Write wrapper diagnostics to stderr

Env clean options:
  --profile flex|ot2              Delete only the selected profile
  --yes                           Skip the confirmation prompt

Other:
  --help, -h                      Show this help
  --version, -v                       Show the version
  `
