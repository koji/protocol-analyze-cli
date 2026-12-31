# `protocol-analyze-cli` 実装案

## 1. 目的と前提

TypeScript 製の CLI から、Flex 用と OT-2 用の 2 つの Python analyzer を自動構築して呼び出す。

- Flex 用: 最新の `opentrons` を固定バージョンで利用
- OT-2 用: `opentrons==9.0.0`（API 2.28 対応、OT-2 simulator を含む）を利用
- Python 環境は `uv` で初回実行時に自動構築し、キャッシュディレクトリに保存する
- analyzer のプロファイルは `--robot-type ot2|flex` で選択し、端末では未指定時に ot2 / flex を対話選択できる。非対話環境では `--robot-type` を必須にする
- プロトコル内の `robotType` や `apiLevel` の検証は `opentrons.cli analyze` に任せる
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
    cli/
      analyze.ts        # analyze の入力検証、robotType 選択、上書き確認、analyzer 実行
      args.ts           # analyze / env の引数定義と parseArgs による解析
      deps.ts           # テスト用依存（コマンド実行、プロンプト、キャッシュ先）の受け渡し
      env.ts            # env setup / status / clean サブコマンド
      output.ts         # デフォルト出力パスの解決と上書き確認
      prompts.ts        # robotType 選択、上書き確認、キャッシュ削除確認の対話プロンプト
      run.ts            # コマンドの振り分け、ヘルプ・バージョン表示、CLI の実行
    provision/
      clean.ts          # ロックと lease を待ってからキャッシュを削除
      command.ts        # 子プロセスの実行と uv の探索
      environment.ts    # uv による venv 構築、ready marker の検証、lease 付きの取得
      lease.ts          # 実行中 analyzer の lease 作成と完了待ち
      lock.ts           # プロファイル単位のファイルロックと stale ロックの回収
      paths.ts          # キャッシュルート、プロファイルディレクトリ、Python 実行パス
      status.ts         # 環境の構築状態と Python の動作確認
    cli.ts              # エントリポイント、起動時のエラー処理、公開エクスポート
    analyzers.ts        # analyzer のバージョン固定マニフェスト
    types.ts            # 共通型
    provision.ts        # provision 配下の公開 API をまとめるバレル
    runAnalyzer.ts      # Python CLI の起動、JSON 出力の受け渡し、一時ファイル管理
    logger.ts           # 標準エラーへのログ出力（verbose 制御）
    constants.ts        # ヘルプ文
  tests/
    cli.test.ts
    provision.test.ts
    runAnalyzer.test.ts
  README.md
  README_JA.md
  LICENSE
```

`package.json` の `bin` は `protocol-analyze` と短縮エイリアス `paz` を公開する。

```json
{
  "name": "protocol-analyze-cli",
  "type": "module",
  "bin": {
    "protocol-analyze": "./dist/cli.js"
  },
  "engines": {
    "node": ">=22.12"
  }
}
```

## 3. データ構造

まず境界で扱う型を固定する。

```ts
// src/types.ts
export type RobotProfile = 'flex' | 'ot2'

export interface AnalyzerSpec {
  profile: RobotProfile
  python: string
  packageName: 'opentrons'
  version: string
}

export interface CliOptions {
  inputs: string[]
  jsonOutput?: string
  check: boolean
  rtpValues?: string
  rtpFiles?: string
  logOutput?: string
  logLevel?: string
  leaks: boolean
  leaksDebug: boolean
  flexPython?: string
  ot2Python?: string
  verbose?: boolean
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

## 5. robotType の選択

analyzer のプロファイルは Python / JSON のソースから推測せず、ユーザーが選ぶ。protocol を書いた時点で robotType は確定しているため、静的解析の取りこぼしで誤った analyzer を選ぶより、明示選択を優先する。

### 5.1 選択ルール

- `--robot-type ot2|flex` が指定されていればそれを使う
- 未指定で stdin が TTY なら、stderr に選択肢を表示し stdin から入力を受ける
  - `1` / `ot2` / `OT-2` を `ot2`、`2` / `flex` / `OT-3` を `flex` として扱う
  - 不正な入力は再入力、EOF や中断はエラーにする
- 未指定で非対話環境なら、`--robot-type ot2|flex` を指定するようエラーにする
- 入力パスの存在確認だけは wrapper で行い、プロトコル形式・`robotType`・`apiLevel` の検証は `opentrons.cli analyze` に任せる
- JSON の `robot.model` などの自動判定は行わない

### 5.2 プロファイルと analyzer

| profile | 用途 | analyzer |
|---|---|---|
| `ot2` | OT-2 プロトコル | `opentrons==9.0.0` |
| `flex` | Flex プロトコル | `opentrons==10.2.0` |

選択したプロファイルの analyzer 環境を lease 付きで取得し、解析終了まで lease を保持する。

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

### 6.5 既存の Python 環境を使う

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

  return args
}
```

Runtime Parameters の入力ファイル（`--rtp-values` / `--rtp-files`）は、wrapper で内容を解析・検証せず、指定されたパスをそのまま Python CLI に転送する。相対パスは CLI のカレントディレクトリ基準で解決され、ファイル形式やエラー時の挙動は選択した `opentrons` バージョンの仕様に従う。

### 7.2 stdout 混入対策

Python プロトコルの `print()` が stdout に出るため、`--json-output=-` のときは一時ファイルに書かせる。

- 子プロセスの stdout / stderr は両方 CLI の stderr に転送する
- Python には一時ファイルのパスを `--json-output` として渡す
- 子プロセス終了後、成功していれば一時ファイルの内容を CLI の stdout に書き出す
- `--json-output` が通常のファイルパスなら、そのまま Python に書かせる
- `--json-output` を値なしで指定した場合は、単一ファイル入力の名前から `<input>.analysis.json` を生成する。複数入力やディレクトリ入力では明示パスを要求する
- 出力先が既に存在する場合は端末で上書き確認を行い、非対話環境では `--overwrite` が必要
- Python には一時ファイルに書かせ、完了後に出力先へ原子的に公開する。上書きが許可されていない場合は既存ファイルを上書きしない no-clobber 公開にする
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
    jsonPath: path.join(tempDir, 'analysis.json'),
  }

  try {
    const args = buildAnalyzerArgs(options, tempOutputs)
    const code = await spawnAndPipeToStderr(python, args, logger)

    if (code === 0 || options.jsonOutput === '-') {
      if (tempOutputs.jsonStdout && (await fileExists(tempOutputs.jsonPath))) {
        process.stdout.write(await fs.readFile(tempOutputs.jsonPath))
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
- `uv` 不足、環境構築失敗、非対話環境での `--robot-type` 未指定などのラッパー固有エラーは終了コード `2` とし、原因を stderr に出す

## 8. CLI のサブコマンド

```text
protocol-analyze analyze <files...> [options]
protocol-analyze env setup
protocol-analyze env status
protocol-analyze env clean
```

### `analyze`

- `--robot-type` または端末での対話選択でプロファイルを決める
- 対応する analyzer を `acquireAnalyzer()` で準備する
- `runAnalyzer()` を実行する
- 出力値を省略した場合は入力ファイル名から既定の出力パスを生成し、既存ファイルは確認してから上書きする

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
// src/cli.ts の analyze フロー
const profileFromFlag =
  values['robot-type'] !== undefined ? parseRobotProfile(values['robot-type']) : undefined
validateAnalyzerOptions(options)
await validateInputPaths(positionals)

let profile = profileFromFlag
if (profile === undefined) {
  if (deps.promptRobotProfile !== undefined) profile = await deps.promptRobotProfile()
  else if (process.stdin.isTTY) profile = await promptRobotProfile(process.stdin, process.stderr)
  else throw new Error('--robot-type ot2|flex を指定してください (非対話環境では選択できません)')
}

const spec = profile === 'flex' ? ANALYZERS.flex : ANALYZERS.ot2
const lease = await acquireAnalyzer(spec)
try {
  return await runAnalyzer(lease.python, options, log)
} finally {
  await lease.release()
}
```

選択したプロファイルの環境は lease を保持したまま解析し、終了後に解放する。

## 10. エラーと UX

- 環境構築中のメッセージは必ず stderr に出す（stdout は JSON 専用）
- robotType の選択プロンプトも stderr に出す
- 初回実行時だけ、どの analyzer を構築しているかと進捗を表示する
- 2 回目以降は環境チェックのログを出さず、解析だけを実行する
- `--log-level` は Python CLI にそのまま渡し、ラッパー自身のログは `--verbose` など別オプションにする
- 非対話環境で `--robot-type` が未指定なら、`--robot-type ot2|flex` を指定するよう案内する
- `uv` 不在時はインストール先 URL と環境変数を案内する
- 部分構築で失敗した場合は、一時ディレクトリを削除して次回再構築できる状態にする

## 11. テスト方針

### ユニットテスト

- `cli.ts`:
  - `--robot-type` の解釈と不正値のエラー
  - 端末での対話選択（番号・名前・不正入力の再入力・EOF）
  - 非対話環境で未指定時のエラー
  - 解析中の lease 保持と終了時の解放
  - help / version、`env` サブコマンド
- `provision.ts`: キャッシュヒット、初回構築、部分構築、同時実行ロック、`uv` 不在、lease と clean の待ち合わせ
- `runAnalyzer.ts`: stdout 一時ファイルへの退避、終了コード、シグナル、一時ファイル削除

### 結合テスト

- リポジトリの OT-2 / Flex プロトコル fixture を使って実際に解析し、`result`、`robotType`、`commands` の上位フィールドを確認する
- `--robot-type ot2` と `--robot-type flex` で、それぞれ `opentrons==9.0.0` と最新版の analyzer が選ばれることを確認する
- ネットワークなしの状態で 2 回目以降が動くことを確認する
- CI では `env setup` を事前に実行してキャッシュを再利用するジョブと、初回セットアップを含むジョブを分ける

## 12. 段階的な実装順序

1. `cli.ts` で robotType の明示選択と端末での対話選択を実装し、テストで固定する
2. `provision.ts` で 1 プロファイルの構築・キャッシュ・ロック・検証を通す
3. `runAnalyzer.ts` で Python CLI の起動、stdout 分離、終了コード伝播を通す
4. `cli.ts` で 2 プロファイルへの振り分けと `env` サブコマンドを追加する
5. 実プロトコルでの結合テスト、README、GitHub Actions、npm 公開設定を追加する

## 13. 将来の拡張

- `uv` 単体バイナリをプラットフォーム別 optional dependency として同梱する
- lockfile を生成して `uv pip sync --require-hashes` を使い、依存解決をさらに固定する
- 出力 JSON のトップレベル構造を検証する `--validate` オプションを追加する
- 複数プロトコルを受け取って並列解析するバッチモードを追加する
