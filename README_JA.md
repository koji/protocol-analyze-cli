# Protocol Analyze CLI

Opentrons の Python / JSON プロトコルを、Flex 用と OT-2 用の固定バージョン analyzer で解析する TypeScript 製 CLI です。

- Flex: `opentrons==10.2.0`
- OT-2: `opentrons==9.0.0`
- Python 環境は初回実行時に `uv` で構築し、OS のキャッシュディレクトリに保存します
- 初回構築後はオフラインで動作します

## 必要環境

- Node.js 22.12 以上
- `uv`（PATH 上にあるか、`PROTOCOL_ANALYZE_UV_PATH` で指定）

## ビルド

```bash
pnpm install
pnpm build
```

`protocol-analyze` コマンドは `dist/cli.js` に出力されます。

## 使い方

```bash
# プロトコルを解析して analysis JSON を stdout に出す
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# 端末で --robot-type を省略すると ot2 / flex を対話的に選択できる
protocol-analyze analyze protocol.py --json-output -

# 出力をファイルに書く / --check で検証する
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# zip バンドルなども選択した analyzer で解析する
protocol-analyze analyze bundle.zip --robot-type flex --json-output -

# 既存の Python 環境を使う
protocol-analyze analyze protocol.py --robot-type flex --flex-python /path/to/python --json-output -
```

### サブコマンド

```bash
protocol-analyze env setup            # flex / ot2 の両方を事前構築
protocol-analyze env status           # キャッシュと python -c の状態を表示
protocol-analyze env clean --yes      # キャッシュ全体を削除
protocol-analyze env clean --profile ot2 --yes
```

### 主なオプション

| オプション | 説明 |
|---|---|
| `--json-output <path \| ->` | analysis JSON の出力先（`-` で stdout） |
| `--human-json-output <path \| ->` | human-readable JSON の出力先 |
| `--check` | 解析結果を検証する |
| `--rtp-values <path>` / `--rtp-files <path>` | Python CLI へそのまま転送 |
| `--log-output <path>` / `--log-level <level>` | Python CLI へそのまま転送 |
| `--leaks` / `--leaks-debug` | Python CLI へそのまま転送 |
| `--robot-type ot2\|flex` | analyzer のプロファイル。省略時は端末で対話選択し、非対話環境では必須 |
| `--flex-python <path>` / `--ot2-python <path>` | 指定した Python 実行ファイルを使う |
| `--verbose` | ラッパー自身の診断ログを stderr に出す |

ラッパー固有のエラー（`uv` 不在、環境構築失敗、非対話環境での `--robot-type` 未指定など）は終了コード `2` で返します。analyzer の終了コードはそのまま返します。

## 開発

```bash
pnpm typecheck
pnpm test
pnpm lint
pnpm fmt:check
```

## 公開

```bash
npm login
pnpm publish:npm
```

`prepublishOnly` でパッケージ化の前に `dist/` をビルドします。新しいバージョンを公開する前に `package.json` の `version` を更新してください。
