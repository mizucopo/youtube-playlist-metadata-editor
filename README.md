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

- [OS 別の起動とソースからの実行](docs/installation.md)
- [Google 接続の設定・復元・解除](docs/google-connection.md)
- [プレイリストを編集して YouTube に保存する](docs/playlist-editing.md)
- [開発環境と品質チェック](docs/development.md)
- [変更管理とリリース](docs/change-management.md)
- [サードパーティーライセンス](THIRD-PARTY-LICENSES.txt)
