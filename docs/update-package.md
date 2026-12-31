# update flow when pypi is updated

1. src/analyzers.ts の固定バージョンを更新する
    • ANALYZERS.flex.version と ANALYZERS.ot2.version を新しいバージョンに変更します。
    • 新しい opentrons が別の Python を要求する場合は PYTHON_VERSION も変更します。
    • 環境構築時はインストール後に opentrons.__version__ を検証し、ANALYZERS の値と一致しないと失敗します。
  2. ドキュメントのバージョン表記を更新する
    • README.md と README_JA.md の冒頭にある opentrons==... の表記。
    • docs/analyze-cli.md のバージョン表・キャッシュ例・確認手順にある固定バージョン表記。
  3. テストの期待値を更新する
    • tests/provision.test.ts に 9.0.0 や ot2-opentrons-9.0.0-... のハードコードがあります。
    • tests/cli.test.ts にも flex-opentrons-10.2.0-... などのディレクトリ名期待値があります。
    • 定数参照にできる箇所は ANALYZERS を使う形にすると、次回以降の更新箇所を減らせます。
  4. 変更履歴とリリースを更新する
    • CHANGELOG.md と CHANGELOG_JA.md にバージョン更新を追記します。
    • CLI として公開する場合は package.json の version を上げ、pnpm fmt、pnpm typecheck、pnpm lint、pnpm fmt:check、pnpm test、pnpm build を通してから公開します。
  5. 実環境で確認する
    • pnpm build 後に node dist/cli.js env setup と node dist/cli.js env status を実行し、Flex / OT-2 の両方が新しいバージョンで ready になることを確認します。
    • test-protocol のサンプルを --robot-type ot2 / --robot-type flex で実行し、解析が通ることを確認します。
    • キャッシュは プロファイル-opentrons-バージョン-python-OS の単位で分かれるため、旧バージョンのキャッシュは残ります。env clean --profile ot2 は旧バージョンだけでなく指定プロファイルの全キャッシュ（現行バージョンを含む）を削除し、env clean は全プロファイルのキャッシュを削除します。旧バージョンのキャッシュだけを削除するコマンドはありません。
