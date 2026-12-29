# 開発環境と品質チェック

開発環境で実行する場合は README の「OS 別の起動とソースからの実行」を参照し、アプリの画面処理と Rust 側を同時に検証してください。

## 文書索引

- [言語・ツール設定と製品側で管理する範囲](language-configuration.md)
  - [TypeScript と Tauri の品質チェック](../.codex/languages/typescript.md)
  - [Rust ツールチェーンとロックファイル](../.codex/languages/rust.md)
- [Tauri の画面・ダイアログ・キーボード操作の共通部品](tauri-gui.md)
- [OS の資格情報ストアと保管の契約テスト](tauri-credentials.md)
- [PR でのネイティブビルドと ZIP 起動検証](native-pr-checks.md)
- [依存関係のセキュリティ検査](security-checks.md)
