# Protocol Analyze CLI

[English](README.md) | 日本語 | [简体中文](README_ZH.md) | [Español](README_ES.md)

Opentrons の Python / JSON プロトコルを、Flex 用と OT-2 用の固定バージョン analyzer で解析する TypeScript 製 CLI です。

## デモ

https://github.com/user-attachments/assets/c61005bd-f604-4d5e-95df-d3a25e1039fb

## 現在の analyzer バージョン

| CLI パッケージ | Flex analyzer | OT-2 analyzer | Python |
|---|---|---|---|
| `protocol-analyze-cli@0.0.7` | `opentrons==10.2.0` | `opentrons==9.0.0` | 3.12 |

- Python 環境は初回実行時に `uv` で構築し、OS のキャッシュディレクトリに保存します
- 初回構築後はオフラインで動作します

## 必要環境

- Node.js 22.12 以上
- `uv`（PATH 上にあるか、`PROTOCOL_ANALYZE_UV_PATH` で指定）

## インストール

```bash
npm install -g protocol-analyze-cli
```

これで `protocol-analyze` と `paz` コマンドが使えるようになります。

## 使い方

`paz` は `protocol-analyze` の短縮エイリアスです。以下の例はどちらのコマンドでも動作します。

```bash
# プロトコルを解析して analysis JSON を stdout に出す
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# 端末で --robot-type を省略すると ot2 / flex を対話的に選択できる
protocol-analyze analyze protocol.py --json-output -

# 出力をファイルに書く / --check で検証する
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# 出力値を省略すると入力ファイルの隣に protocol.analysis.json を出力する
protocol-analyze analyze protocol.py --robot-type flex --json-output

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
| `--json-output [path \| -]` | 機械可読な analysis JSON。値を省略すると入力ファイルの隣に `<input>.analysis.json` を出力（`-` で stdout） |
| `--check` | 解析結果を検証する |
| `--rtp-values <path>` / `--rtp-files <path>` | Python CLI へそのまま転送 |
| `--log-output <path>` / `--log-level <level>` | Python CLI へそのまま転送 |
| `--leaks` / `--leaks-debug` | Python CLI へそのまま転送 |
| `--robot-type ot2\|flex` | analyzer のプロファイル。省略時は端末で対話選択し、非対話環境では必須 |
| `--flex-python <path>` / `--ot2-python <path>` | 指定した Python 実行ファイルを使う |
| `--overwrite` | 既存の出力ファイルを確認なしで上書きする |
| `--verbose` | ラッパー自身の診断ログを stderr に出す |

### Runtime Parameters

`--rtp-values <path>` と `--rtp-files <path>` は flex / ot2 のどちらでも受け付け、値をそのまま `opentrons.cli analyze` へ転送します。ラッパー側ではファイルの解析や検証は行わず、形式やエラー時の挙動は選択した `opentrons` バージョンの仕様に従います。相対パスはコマンドのカレントディレクトリ基準で解決されます。

```bash
protocol-analyze analyze protocol.py --robot-type flex --rtp-values values.json --json-output -
```

既定の出力名は単一ファイル入力の場合だけ利用できます。出力先が既に存在する場合は端末で上書き確認を行い、非対話環境では `--overwrite` を指定するか別の出力先を指定してください。

ラッパー固有のエラー（`uv` 不在、環境構築失敗、非対話環境での `--robot-type` 未指定など）は終了コード `2` で返します。analyzer の終了コードはそのまま返します。

## 開発

ソースから実行する場合は依存関係をインストールしてビルドします。

```bash
pnpm install
pnpm build
```

ビルドは `src/` を `dist/cli.js` に出力し、`protocol-analyze` と `paz` コマンドを提供します。

変更前には次のチェックを実行します。

```bash
pnpm typecheck   # 型チェック
pnpm test        # テストの実行
pnpm lint        # oxlint による lint
pnpm fmt:check   # oxfmt によるフォーマットチェック
```

リリースの公開手順は [docs/publishing.md](docs/publishing.md) にあります。
