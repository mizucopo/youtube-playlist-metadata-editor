# YouTube Playlist Metadata Editor

YouTube のプレイリスト順に動画・ライブを並べ、タイトルと概要欄を比較しながらまとめて編集するデスクトップアプリです。

![タイトルと概要欄の編集前後を左右に並べたメイン画面](docs/images/playlist-editor.png)

架空のサンプルデータで「週末のパン作り」の動画 3 件に概要欄テンプレートを反映し、1 件目のタイトルと本文を編集した例です。

## インストール

Apple Silicon 搭載の Mac では Homebrew でインストールできます。Finder の「アプリケーション」から YouTube Playlist Metadata Editor を開きます。

```sh
brew install --cask mizucopo/tap/youtube-playlist-metadata-editor
```

ZIP を使う場合は、[最新安定版の Assets](https://github.com/mizucopo/youtube-playlist-metadata-editor/releases/latest) から下表の製品 ZIP をダウンロードし、新しいフォルダーに展開します。「Source code」はソースのアーカイブです。

| 対応環境             | ZIP 名の末尾         | 起動するファイル |
| -------------------- | -------------------- | ---------------- |
| Mac（Apple Silicon） | `-macos-arm64.zip`   | `.app`           |
| Windows（x64）       | `-windows-x64.zip`   | `.exe`           |
| Windows（ARM64）     | `-windows-arm64.zip` | `.exe`           |
| Linux（x86_64）      | `-linux-x86_64.zip`  | `.AppImage`      |

Windows には WebView2 Runtime、Linux には WebKitGTK 4.1 とデスクトップセッションが必要です。詳しい準備は索引の「OS 別の起動とソースからの実行」を参照してください。

## 最初の編集

1. Google Cloud で YouTube Data API v3 を有効にし、「デスクトップ アプリ」用 OAuth クライアントの JSON を取得します。
2. アプリ上部の「Google に接続」で JSON を選び、「ブラウザーで認証」を押します。編集するチャンネルへのアクセスを許可します。
3. 「プレイリスト」で対象を選び、各動画の「編集後」でタイトルや概要欄を編集します。共通のヘッダーやフッターを付けるには「概要欄テンプレート」に入力し、「全件の下書きを作成」を押します。
4. 編集は端末上の下書きです。「適用」または「変更のある N 件をまとめて適用」を押すと YouTube に保存されます。

未適用の下書きは終了時に消えます。更新・診断などでアプリを終了する前に、必要な内容をコピーしてください。手動の更新確認はメイン画面右下のバージョン表示から開けます。

バグ報告や要望は [GitHub Issues](https://github.com/mizucopo/youtube-playlist-metadata-editor/issues) で受け付けています。

## ドキュメント

### 利用とトラブル対応

- [OS 別の起動とソースからの実行](docs/installation.md)
- [Google 接続の設定・復元・解除](docs/google-connection.md)
- [プレイリストの編集・概要欄テンプレート・保存競合](docs/playlist-editing.md)
  - [個別適用時の HTTP 応答の診断](docs/apply-diagnostics.md)
- [アプリの更新画面と配布 ZIP の保存](docs/tauri-updater.md)

### 開発と検証

- [言語・ツール設定と製品側で管理する範囲](docs/language-configuration.md)
  - [TypeScript と Tauri の品質チェック](.codex/languages/typescript.md)
  - [Rust ツールチェーンとロックファイル](.codex/languages/rust.md)
- [Tauri の画面・ダイアログ・キーボード操作の共通部品](docs/tauri-gui.md)
- [OS の資格情報ストアと保管の契約テスト](docs/tauri-credentials.md)
- [PR でのネイティブビルドと ZIP 起動検証](docs/native-pr-checks.md)
- [依存関係のセキュリティ検査](docs/security-checks.md)

### 変更の進め方

- [エージェントの作業ルール](AGENTS.md)
  - [用語と設計資料の扱い](docs/agents/domain.md)
  - [作業範囲から選ぶ Codex スキル](docs/agents/skills.md)
    - [Copier のローカル適用](.agents/skills/mz-apply-copier-template/SKILL.md)
    - [Copier の定例更新 PR](.agents/skills/mzz-apply-copier-pr/SKILL.md)
      - [テンプレート更新のレビュー指摘を追跡する手順](.agents/skills/mzz-apply-copier-pr/references/review-issue-cycle.md)
    - [通常の実装 PR の完了手順](.agents/skills/mzz-finish-pr/SKILL.md)
      - [PR 差分の自己レビュー](.agents/skills/mzz-finish-pr/references/candidate-review.md)
      - [GitHub レビューの依頼と対応](.agents/skills/mzz-finish-pr/references/github-review-cycle.md)
    - [コミットを作成するスキル](.agents/skills/mz-commit/SKILL.md)
    - [既存コミットから PR を作成するスキル](.agents/skills/mz-create-pr/SKILL.md)
  - [README と文書の整理方針](docs/agents/readme.md)
- [Issue の運用と着手条件](docs/agents/issue-tracker.md)
  - [Issue と PR のラベルの用途](docs/agents/triage-labels.md)
- [PR の運用とリリース分類](CONTRIBUTING.md)
  - [コミットの形式と手順](docs/agents/commits.md)
  - [既存コミットから PR を作成する手順](docs/agents/create-pr.md)
    - [公開判断・分類ラベル・完了条件](.agents/skills/mz-create-pr/references/release-classification.md)
    - [PR のタイトル・本文・分類の更新](.agents/skills/mzz-finish-pr/references/pr-metadata.md)
    - [PR 本文のひな形](.github/pull_request_template.md)
  - [必須 CI と Codex レビューの確認](docs/agents/codex-review.md)

### 配布とライセンス

- [採番・公開と失敗時の復旧](docs/release.md)
  - [対応 OS 向け配布物の構成](docs/native-distribution-configuration.md)
  - [Homebrew Tap への公開通知](docs/homebrew-tap-notification.md)
- [サードパーティーライセンス](THIRD-PARTY-LICENSES.txt)
