# youtube-playlist-metadata-editor

YouTubeのプレイリストを起点に動画・ライブのタイトルと概要欄を一括編集するデスクトップアプリ

## 起動と Google 接続

1. Node.js と Rust は [.node-version](.node-version) と [rust-toolchain.toml](rust-toolchain.toml) の指定を使います。OS ごとの開発依存を用意します。[Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)
2. Google Cloud プロジェクトで YouTube Data API v3 を有効にし、OAuth の同意画面を設定します。テスト公開のプロジェクトでは、接続する Google アカウントをテストユーザーに追加します。[OAuth クライアントの作成手順](https://developers.google.com/identity/protocols/oauth2/native-app)
3. 「デスクトップ アプリ」タイプの OAuth クライアントを作成し、JSON をダウンロードします。`npm install` と `npm run tauri dev` でアプリを起動して、「Google に接続」から JSON を選択します。既定のブラウザーで編集するチャンネルへのアクセスを許可します。

OAuth クライアント情報とトークンは接続中だけメモリに保持します。アプリを起動し直すと再接続が必要です。最終回の設定はアプリ内にプレイリストごとに保存します。

「接続を解除」では Google Cloud プロジェクトに付与した許可を取り消し、このアプリに保存した最終回の設定と未適用の下書きを消去します。Google アカウント側からも許可を取り消せます。[Google アカウントの接続管理](https://myaccount.google.com/connections)

## 編集と保存

プレイリスト URL を読み込み、必要なテンプレート行を `見出し：内容` の形式で選びます。「全件の下書きを作成」で概要欄の案を表示し、右側でタイトルと概要欄を編集できます。`{{前の動画}}` と `{{次の動画}}` は公開動画へのリンクに展開します。

「新規用」の概要欄は、最終回が「指定なし」のときにコピーできます。YouTube Studio で作成中の動画・ライブに貼り付けて使います。

「適用」または件数付きの一括適用ボタンで、タイトル・概要欄を保存します。読み込み後に YouTube 上で変更があった場合は最新の内容が表示されます。最新の内容を基準に下書きを見直し、再度適用してください。一括保存で失敗した項目は「再試行」で保存できます。
