# `protocol-analyze-cli` 実装案

## 1. 目的と前提

TypeScript 製の CLI から、Flex 用と OT-2 用の 2 つの Python analyzer を自動構築して呼び出す。

- Flex 用: 最新の `opentrons` を固定バージョンで利用
- OT-2 用: `opentrons==9.0.0`（API 2.28 対応、OT-2 simulator を含む）を利用
- Python 環境は `uv` で初回実行時に自動構築し、キャッシュディレクトリに保存する
- Python プロトコルは `requirements.robotType`、JSON プロトコルは `robot.model` で振り分ける
- 生成される analysis JSON は Python の `opentrons.cli analyze` の出力をそのまま返す

前提:

- Node.js は v22.12 以上（`node:util` の `parseArgs` と `node:child_process` を使用）
- `uv` はユーザー環境の PATH にあるか、`PROTOCOL_ANALYZE_UV_PATH` で指定する
- 初回実行時のみネットワーク接続が必要。構築後はオフラインで動作する

## 2. リポジトリ構成

```text
protocol-analyze-cli/
  package.json
  tsconfig.json
  vitest.config.ts
  src/
    cli.ts              # エントリポイント、サブコマンド、引数解析
    analyzers.ts        # analyzer のバージョン固定マニフェスト
    types.ts            # 共通型
    detectRobotType.ts  # 入力ファイルから robotType / apiLevel を判定
    pythonLiteral.ts    # Python のトップレベルリテラル辞書パーサー
    provision.ts        # uv による環境構築、キャッシュ、ロック
    runAnalyzer.ts      # Python CLI の起動と JSON 出力の受け渡し
    logger.ts
  tests/
    detectRobotType.test.ts
    pythonLiteral.test.ts
    provision.test.ts
    cli.test.ts
  README.md
  LICENSE
```

`package.json` の `bin` は `protocol-analyze` を公開する。

```json
{
  "name": "protocol-analyze-cli",
  "type": "module",
  "bin": {
    "protocol-analyze": "./dist/cli.js"
  },
  "engines": {
    "node": ">=20"
  }
}
```

## 3. データ構造

まず境界で扱う型を固定する。

```ts
// src/types.ts
export type RobotProfile = 'flex' | 'ot2'
export type RobotType = 'OT-2 Standard' | 'OT-3 Standard'

export interface AnalyzerSpec {
  profile: RobotProfile
  python: string
  packageName: 'opentrons'
  version: string
}

export interface DetectionResult {
  profile: RobotProfile
  robotType: RobotType
  apiVersion: string | null
  schemaVersion: number | null
  source: 'override' | 'json' | 'python'
  message?: string
}

export interface CliOptions {
  inputs: string[]
  jsonOutput?: string
  humanJsonOutput?: string
  check: boolean
  rtpValues?: string
  rtpFiles?: string
  logOutput?: string
  logLevel?: string
  leaks: boolean
  leaksDebug: boolean
  robotTypeOverride?: RobotProfile
  flexPython?: string
  ot2Python?: string
  mainFile?: string
}

export interface ReadyMarker {
  schemaVersion: 1
  profile: RobotProfile
  python: string
  packageName: string
  packageVersion: string
  createdAt: string
}
```

## 4. analyzer マニフェスト

実行時に `latest` を取得せず、CLI のリリース時にバージョンを固定する。

```ts
// src/analyzers.ts
import type { AnalyzerSpec, RobotProfile } from './types.js'

export const ANALYZERS: Record<RobotProfile, AnalyzerSpec> = {
  flex: {
    profile: 'flex',
    python: '3.12',
    packageName: 'opentrons',
    version: '10.2.0', // リリース時に最新安定版へ更新する
  },
  ot2: {
    profile: 'ot2',
    python: '3.12',
    packageName: 'opentrons',
    version: '9.0.0',
  },
}
```

バージョンを変更するとキャッシュディレクトリ名が変わるため、古い環境と混ざらない。

## 5. robotType の判定

### 5.1 判定ルール

| 入力 | 判定 |
|---|---|
| JSON プロトコル | `robot.model` が `OT-2 Standard` なら OT-2、`OT-3 Standard` なら Flex |
| Python プロトコル | `requirements.robotType` が `OT-2` なら OT-2、`Flex` / `OT-3` なら Flex |
| Python プロトコルで `robotType` 未指定 | 既存 Python 実装と同じく **OT-2 Standard** |
| `--robot-type ot2\|flex` 指定 | 自動判定を上書き |

API version の検査:

- OT-2: API 2.0〜2.28
- Flex: API 2.15〜最新（現時点では 2.32）
- JSON プロトコル: schema v6〜v8

### 5.2 入力の展開と main ファイルの特定

- 入力パスがディレクトリなら再帰的にファイルを集める
- JSON は `schemaVersion` が数値で `commands` が配列のファイルをプロトコル候補とする
- Python は `def run(` を持つ `.py` を候補とする
- 候補が 1 つならそれを main とする
- 候補が複数、または判定不能なら `--robot-type` を要求してエラーにする
- zip バンドルは MVP では対象外とし、必要なら `--robot-type` で明示できるようにする

### 5.3 Python のトップレベル情報

Python プロトコルの `metadata` と `requirements` はトップレベルのリテラル辞書として書かれる。文字列検索ではなく、小さな Python リテラルパーサーで読む。

対応するリテラル:

- dict、list、tuple、string（シングル / ダブルクォート）、int、float、bool、None
- コメント、末尾カンマ、ネストした辞書
- `metadata: dict = {...}` のようなアノテーション付きのトップレベル代入
- f-string や関数呼び出しなどリテラルでない値は「解析不能」として扱う

```ts
// src/pythonLiteral.ts
export interface PythonStaticInfo {
  metadata: Record<string, unknown> | null
  requirements: Record<string, unknown> | null
  metadataStatus: 'missing' | 'parsed' | 'unparsed'
  requirementsStatus: 'missing' | 'parsed' | 'unparsed'
}

export function extractPythonStaticInfo(source: string): PythonStaticInfo {
  // トップレベルの `metadata = {...}` / `requirements = {...}` を探し、
  // 専用の再帰下降パーサーで評価する。
  // 値がリテラルでない場合は null と unparsed を返す。
  // 詳細実装は tests/pythonLiteral.test.ts で固定する。
  throw new Error('not implemented in this proposal')
}
```

メタデータの解釈:

```ts
// src/detectRobotType.ts
function robotTypeFromPython(req: Record<string, unknown>): RobotType {
  const value = req.robotType
  if (value == null) return 'OT-2 Standard' // 既存実装のデフォルト
  if (value === 'OT-2') return 'OT-2 Standard'
  if (value === 'Flex' || value === 'OT-3') return 'OT-3 Standard'
  throw new Error(`robotType must be 'OT-2' or 'Flex', got ${JSON.stringify(value)}`)
}

export function validateApiVersion(
  robotType: RobotType,
  apiVersion: string | null
): void {
  if (apiVersion == null) {
    throw new Error('apiLevel がプロトコルに定義されていません')
  }
  const [major, minor] = apiVersion.split('.').map(Number)
  if (major !== 2 || Number.isNaN(minor)) {
    throw new Error(`不正な apiLevel: ${apiVersion}`)
  }
  if (robotType === 'OT-3 Standard' && minor < 15) {
    throw new Error(`Flex は API 2.15 以上が必要です (指定: ${apiVersion})`)
  }
  if (robotType === 'OT-2 Standard' && minor > 28) {
    throw new Error(
      `OT-2 は API 2.28 までです (指定: ${apiVersion})。` +
      `Flex 用プロトコルなら robotType を Flex に設定してください。`
    )
  }
}
```

JSON プロトコルの判定:

```ts
function detectFromJson(json: unknown): DetectionResult {
  if (typeof json !== 'object' || json == null) {
    throw new Error('JSON プロトコルの形式が不正です')
  }
  const obj = json as Record<string, unknown>
  const robot = obj.robot as Record<string, unknown> | undefined
  const model = robot?.model
  if (model !== 'OT-2 Standard' && model !== 'OT-3 Standard') {
    throw new Error(`JSON プロトコルの robot.model が不正です: ${String(model)}`)
  }
  return {
    profile: model === 'OT-2 Standard' ? 'ot2' : 'flex',
    robotType: model,
    apiVersion: null,
    schemaVersion: typeof obj.schemaVersion === 'number' ? obj.schemaVersion : null,
    source: 'json',
  }
}
```

## 6. 環境の自動構築

### 6.1 キャッシュ配置

OS ごとのキャッシュディレクトリを使う。

```text
macOS:   ~/Library/Caches/protocol-analyze/analyzers/
Linux:   $XDG_CACHE_HOME/protocol-analyze/analyzers/ または ~/.cache/...
Windows: %LOCALAPPDATA%\protocol-analyze\Cache\analyzers\
```

プロファイルごとのディレクトリ名にバージョンとプラットフォームを含める。

```text
flex-opentrons-10.2.0-py3.12-darwin-arm64/
  .venv/
    bin/python        # Windows は Scripts/python.exe
  .ready.json
ot2-opentrons-9.0.0-py3.12-darwin-arm64/
  .venv/
  .ready.json
```

キャッシュルート決定の実装例:

```ts
// src/provision.ts
import os from 'node:os'
import path from 'node:path'

export function cacheRoot(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'protocol-analyze')
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
      'protocol-analyze',
      'Cache'
    )
  }
  return path.join(
    process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'),
    'protocol-analyze'
  )
}

export function profileDirName(spec: AnalyzerSpec): string {
  const platform = `${process.platform}-${process.arch}`
  return `${spec.profile}-${spec.packageName}-${spec.version}-py${spec.python}-${platform}`
}

export function pythonBinary(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}
```

### 6.2 `uv` の確認

```ts
async function findUv(): Promise<string> {
  const candidate = process.env.PROTOCOL_ANALYZE_UV_PATH ?? 'uv'
  try {
    await runCommand(candidate, ['--version'])
    return candidate
  } catch {
    throw new Error(
      'uv が見つかりません。https://docs.astral.sh/uv/ からインストールするか、' +
      'PROTOCOL_ANALYZE_UV_PATH で実行パスを指定してください。'
    )
  }
}
```

### 6.3 構築の冪等性と排他制御

- `<cacheRoot>/locks/<profile>.lock` を `O_CREAT | O_EXCL` で作成してロックする（PID とトークンを書き、解放時はトークンが一致する場合だけ削除する）
- ロック取得を一定間隔でリトライし、タイムアウトで失敗させる
- 死んだプロセスのロックと古い空ロックは `.reclaim` ファイルで直列化して回収する
- ロック取得後に `.ready.json` とマニフェストを比較する
- 一致すれば既存環境を再利用する
- 一致しなければ一時ディレクトリで構築し、完了後に rename する
- 失敗時は一時ディレクトリとロックを削除する

構築コマンド:

```ts
const venvDir = path.join(tmpDir, '.venv')
const python = pythonBinary(venvDir)

await runCommand(uv, ['venv', '--python', spec.python, venvDir])
await runCommand(uv, [
  'pip',
  'install',
  '--python',
  python,
  `${spec.packageName}==${spec.version}`,
])

// 構築後の簡易検証
await runCommand(python, ['-c', 'import opentrons; print(opentrons.__version__)'])
```

`uv venv --python <version>` で Python が見つからない場合は、uv の managed Python 機能を使うか、事前に `uv python install` を案内する。環境変数で `UV_PYTHON_DOWNLOADS` を調整できる。

### 6.4 `.ready.json`

構築完了後に一時ファイル経由で書き込み、最後に rename する。

```json
{
  "schemaVersion": 1,
  "profile": "ot2",
  "python": "3.12",
  "packageName": "opentrons",
  "packageVersion": "9.0.0",
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

通常実行では `.ready.json` と必要なファイルの存在だけを確認する。`protocol-analyze env status` では実際に `python -c` でバージョンを問い合わせる。

### 6.5 上級者向けの上書き

`--flex-python` / `--ot2-python` が指定された場合は自動構築を行わず、指定された Python 実行ファイルを使う。指定パスが実行可能かだけ確認し、バージョンは Python 側の挙動に任せる。CI や既存の Python 管理環境向けの逃げ道として用意する。

## 7. Python analyzer の起動と出力

### 7.1 引数の組み立て

既存の Python CLI のオプションをそのまま転送する。

```ts
function buildAnalyzerArgs(options: CliOptions, tempOutputs: TempOutputs): string[] {
  const args: string[] = ['-m', 'opentrons.cli', 'analyze']
  args.push(...options.inputs)

  if (options.check) args.push('--check')
  if (options.rtpValues != null) args.push('--rtp-values', options.rtpValues)
  if (options.rtpFiles != null) args.push('--rtp-files', options.rtpFiles)
  if (options.logOutput != null) args.push('--log-output', options.logOutput)
  if (options.logLevel != null) args.push('--log-level', options.logLevel)
  if (options.leaks) args.push('--leaks')
  if (options.leaksDebug) args.push('--leaks-debug')

  if (tempOutputs.jsonStdout) {
    args.push('--json-output', tempOutputs.jsonPath)
  } else if (options.jsonOutput != null) {
    args.push('--json-output', options.jsonOutput)
  }

  if (tempOutputs.humanStdout) {
    args.push('--human-json-output', tempOutputs.humanPath)
  } else if (options.humanJsonOutput != null) {
    args.push('--human-json-output', options.humanJsonOutput)
  }

  return args
}
```

### 7.2 stdout 混入対策

Python プロトコルの `print()` が stdout に出るため、`--json-output=-` / `--human-json-output=-` のときは一時ファイルに書かせる。

- 子プロセスの stdout / stderr は両方 CLI の stderr に転送する
- Python には一時ファイルのパスを `--json-output` として渡す
- 子プロセス終了後、成功していれば一時ファイルの内容を CLI の stdout に書き出す
- `--json-output` / `--human-json-output` が通常のファイルパスなら、そのまま Python に書かせる
- 両方の出力先が `-` の場合は、事前にエラーにする（両方の JSON が連結されて壊れるため）
- 出力オプションがなく `--check` もない場合は、Python CLI と同じく引数エラーにする

### 7.3 子プロセス実行

```ts
export async function runAnalyzer(
  python: string,
  options: CliOptions,
  logger: Logger
): Promise<number> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'protocol-analyze-'))
  const tempOutputs: TempOutputs = {
    jsonStdout: options.jsonOutput === '-',
    humanStdout: options.humanJsonOutput === '-',
    jsonPath: path.join(tempDir, 'analysis.json'),
    humanPath: path.join(tempDir, 'analysis.human.json'),
  }

  try {
    const args = buildAnalyzerArgs(options, tempOutputs)
    const code = await spawnAndPipeToStderr(python, args, logger)

    if (code === 0 || options.jsonOutput === '-') {
      if (tempOutputs.jsonStdout && (await fileExists(tempOutputs.jsonPath))) {
        process.stdout.write(await fs.readFile(tempOutputs.jsonPath))
      }
      if (tempOutputs.humanStdout && (await fileExists(tempOutputs.humanPath))) {
        process.stdout.write(await fs.readFile(tempOutputs.humanPath))
      }
    }
    return code
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}
```

実際には `--check` でエラーがあっても JSON が生成されている場合があるため、一時ファイルが存在すれば終了コードに関係なく stdout へコピーするかを仕様として決める。Python CLI の挙動に合わせるなら、終了コードとファイル生成の両方を確認して扱う。

### 7.4 シグナルと終了コード

- 子プロセス起動中に SIGINT / SIGTERM を受けたら子プロセスを kill し、一時ディレクトリを削除する
- 通常終了では Python CLI の終了コードをそのまま返す
- `--check` で解析エラーがある場合、Python 側の `-1` はシェル上では `255` になる。既存 CLI と挙動を揃える
- `uv` 不足、環境構築失敗、robotType 判定不能などのラッパー固有エラーは終了コード `2` とし、原因を stderr に出す

## 8. CLI のサブコマンド

```text
protocol-analyze analyze <files...> [options]
protocol-analyze env setup
protocol-analyze env status
protocol-analyze env clean
```

### `analyze`

- 入力から robotType を判定
- 対応する analyzer を `ensureAnalyzer()` で準備
- `runAnalyzer()` を実行

### `env setup`

- `flex` と `ot2` の両方を事前構築する
- CI や Docker イメージ作成時に使う
- 構築進捗は stderr に出す

### `env status`

- 各プロファイルのキャッシュパス、`.ready.json` の有無、`python -c` の結果を表示する
- JSON 出力は必須ではない

### `env clean`

- キャッシュディレクトリ全体、または `--profile flex|ot2` 指定分だけを削除する
- 確認プロンプトは非対話環境を考慮して `--yes` を用意する

## 9. CLI エントリポイントの実装イメージ

```ts
#!/usr/bin/env node
// src/cli.ts
import { parseArgs } from 'node:util'
import { ANALYZERS } from './analyzers.js'
import { detectRobotType } from './detectRobotType.js'
import { ensureAnalyzer } from './provision.js'
import { runAnalyzer } from './runAnalyzer.js'
import { log } from './logger.js'

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2)
  const command = rawArgs[0] === 'env' || rawArgs[0] === 'analyze' ? rawArgs.shift()! : 'analyze'

  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      'json-output': { type: 'string' },
      'human-json-output': { type: 'string' },
      check: { type: 'boolean', default: false },
      'rtp-values': { type: 'string' },
      'rtp-files': { type: 'string' },
      'log-output': { type: 'string' },
      'log-level': { type: 'string' },
      leaks: { type: 'boolean', default: false },
      'leaks-debug': { type: 'boolean', default: false },
      'robot-type': { type: 'string' },
      'flex-python': { type: 'string' },
      'ot2-python': { type: 'string' },
    },
  })

  if (command === 'env') {
    return await handleEnvCommand(positionals, values)
  }

  if (positionals.length === 0) {
    throw new Error('解析するプロトコルファイルを指定してください')
  }

  const options = {
    inputs: positionals,
    jsonOutput: values['json-output'],
    humanJsonOutput: values['human-json-output'],
    check: Boolean(values.check),
    rtpValues: values['rtp-values'],
    rtpFiles: values['rtp-files'],
    logOutput: values['log-output'],
    logLevel: values['log-level'],
    leaks: Boolean(values.leaks),
    leaksDebug: Boolean(values['leaks-debug']),
    robotTypeOverride: parseRobotTypeOverride(values['robot-type']),
    flexPython: values['flex-python'],
    ot2Python: values['ot2-python'],
  }

  const detection = await detectRobotType(options)
  log(`robotType=${detection.robotType} profile=${detection.profile}`)

  const python =
    detection.profile === 'flex'
      ? options.flexPython ?? (await ensureAnalyzer(ANALYZERS.flex))
      : options.ot2Python ?? (await ensureAnalyzer(ANALYZERS.ot2))

  return await runAnalyzer(python, options, log)
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  })
```

## 10. エラーと UX

- 環境構築中のメッセージは必ず stderr に出す（stdout は JSON 専用）
- 初回実行時だけ、どの analyzer を構築しているかと進捗を表示する
- 2 回目以降は環境チェックのログを出さず、解析だけを実行する
- `--log-level` は Python CLI にそのまま渡し、ラッパー自身のログは `--verbose` など別オプションにする
- 判定不能時は `--robot-type ot2|flex` を案内する
- `uv` 不在時はインストール先 URL と環境変数を案内する
- 部分構築で失敗した場合は、一時ディレクトリを削除して次回再構築できる状態にする

## 11. テスト方針

### ユニットテスト

- `pythonLiteral.ts`: 文字列、dict、list、コメント、ネスト、非リテラルの失敗
- `detectRobotType.ts`:
  - JSON の `OT-2 Standard` / `OT-3 Standard`
  - Python の `requirements.robotType` が `OT-2` / `Flex` / `OT-3` / 未指定
  - `apiLevel` の 2.0、2.14、2.15、2.28、2.29 の境界
  - 複数候補ファイル時のエラー
- `provision.ts`: キャッシュヒット、初回構築、部分構築、同時実行ロック、`uv` 不在
- `runAnalyzer.ts`: stdout 一時ファイルへの退避、終了コード、シグナル、一時ファイル削除

### 結合テスト

- リポジトリの OT-2 / Flex プロトコル fixture を使って実際に解析し、`result`、`robotType`、`commands` の上位フィールドを確認する
- `opentrons==9.0.0` と最新版の両方で、同じ CLI 引数から期待どおりの profile が選ばれることを確認する
- ネットワークなしの状態で 2 回目以降が動くことを確認する
- CI では `env setup` を事前に実行してキャッシュを再利用するジョブと、初回セットアップを含むジョブを分ける

## 12. 段階的な実装順序

1. `pythonLiteral.ts` と `detectRobotType.ts` を作り、検出ロジックを単体テストで固定する
2. `provision.ts` で 1 プロファイルの構築・キャッシュ・ロック・検証を通す
3. `runAnalyzer.ts` で Python CLI の起動、stdout 分離、終了コード伝播を通す
4. `cli.ts` で 2 プロファイルへの振り分けと `env` サブコマンドを追加する
5. 実プロトコルでの結合テスト、README、GitHub Actions、npm 公開設定を追加する

## 13. 将来の拡張

- `uv` 単体バイナリをプラットフォーム別 optional dependency として同梱する
- lockfile を生成して `uv pip sync --require-hashes` を使い、依存解決をさらに固定する
- zip プロトコルバンドルの main ファイル検出に対応する
- 出力 JSON のトップレベル構造を検証する `--validate` オプションを追加する
- 複数プロトコルを受け取って並列解析するバッチモードを追加する

