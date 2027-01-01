# パッケージの公開

```bash
npm login
pnpm publish:npm
```

`prepublishOnly` でパッケージ化の前に `dist/` をビルドします。新しいバージョンを公開する前に `package.json` の `version` を更新してください。
