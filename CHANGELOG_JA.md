# 変更履歴

このプロジェクトの主な変更を記録します。

フォーマットは [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に基づき、
バージョンは [Semantic Versioning](https://semver.org/lang/ja/) に従います。

## [0.0.5] - 2026-12-29

### 追加

- README に CLI パッケージと analyzer バージョンの対応表を追加。
- 実行時パラメータ（`--rtp-values` / `--rtp-files`）のドキュメントを追加し、指定ファイルを選択した `opentrons` analyzer にそのまま転送することを記載。
- 固定バージョンの analyzer を更新する手順（`docs/update-package.md`）を追加。

### 変更

- 設計ドキュメントに実行時パラメータ転送の挙動を追記。
- commitlint の許可スコープに `CHANGELOG` を追加。
- 0.0.5 のパッケージバージョンを準備。

## [0.0.4] - 2026-12-29

### 追加

- `--version` の短縮エイリアスとして `-v` を追加し、ヘルプ出力にも記載。

### 変更

- CLI と環境構築の実装を `src/cli/` と `src/provision/` の責務別モジュールに分割（外部からの挙動は変更なし）。
- `src/constatns.ts` を `src/constants.ts` にリネーム。
- 0.0.4 のパッケージバージョンを準備。

## [0.0.3] - 2026-12-29

### 追加

- `protocol-analyze` コマンドの短縮エイリアス `paz` を追加（ヘルプ出力とドキュメントを含む）。

### 変更

- npm パッケージのキーワードを Opentrons、OT-2、Flex、TypeScript、Python、CLI、uv に更新。
- 0.0.3 のパッケージバージョンを準備。

## [0.0.2] - 2026-12-29

### 追加

- Opentrons の Python / JSON プロトコルを固定バージョンの analyzer（Flex: `opentrons==10.2.0`、OT-2: `opentrons==9.0.0`）で解析する TypeScript CLI（`protocol-analyze`）。
- `uv` によるプロファイル単位の analyzer 環境の自動構築、OS キャッシュ、バージョン付きプロファイルディレクトリ、ready marker、ロックファイル、古いロックの回収、一時ビルドの掃除。
- `env setup`、`env status`、`env clean` コマンド（プロファイル指定、確認、クリーンアップの調停を含む）。
- 端末で `--robot-type` を省略したときの対話的なロボットプロファイル選択。非対話環境では必須。
- `--json-output` で明示パス、stdout 用の `-`、単一ファイル入力から導出する既定名 `<input>.analysis.json` に対応。
- 上書き確認プロンプト、`--overwrite`、一時ファイル経由の出力、原子的な no-clobber 公開、`--check` を実行せずキャンセルした場合の終了ステータス。
- Python オーバーライド指定（`--flex-python`、`--ot2-python`）の実行可能性検証とシンボリックリンクを保った絶対パス解決。
- analyzer 実行時の stdout / stderr 分離、opentrons CLI オプション転送、stdout JSON の一時ファイル処理、終了コード伝播、SIGINT / SIGTERM 転送。
- analyzer 実行中の環境を並行クリーンアップから守る in-use lease とプロファイルロック。
- プロンプト、エラー、警告、ステータス出力を含む CLI メッセージの英語化。
- Vitest による単体・結合テスト（ロック、lease、キャンセル、出力競合のシナリオを含む）。
- Oxlint / Oxfmt の設定とスクリプト、Node 22 / 24 での lint、format check、typecheck、test、build を行う GitHub Actions CI。
- npm 公開用スクリプト（`publish:npm`、`prepublishOnly` ビルド）。
- テスト用プロトコル fixture と cz-git / commitlint 設定。
- 英語・日本語の README と設計ドキュメントの更新。

### 変更

- JSON 出力を `--json-output` に統一し、`--human-json-output` を削除。
- 静的な robotType 自動判定をやめ、明示指定または対話選択に変更。
- Node.js の要件をテストツールチェーンに合わせて `>=22.12` に変更。

### 修正

- 古いロック回収とクリーンアップの競合を修正し、並行ビルド、クリーンアップ、analyzer 実行が稼働中の環境やロックを削除しないように変更。
- 相対パスの Python オーバーライド解決を修正し、並行実行時の無許可上書きを防止。

## [0.0.1] - 2026-12-27

### 追加

- 初期リポジトリ構成、CLI 設計ドキュメント（`docs/analyze-cli.md`）、プロジェクト設定、TypeScript 設定、基盤の雛形。
