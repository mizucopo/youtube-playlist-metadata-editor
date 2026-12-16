# youtube-playlist-metadata-editor

YouTubeのプレイリストを起点に動画・ライブのタイトルと概要欄を一括編集するデスクトップアプリ

## ダウンロード

<a name="旧識別子の配布版203-などからの切り替え"></a>
<a name="旧識別子の配布版203などからの切り替え"></a>
2.0.3 以前の配布版をお使いの方は、更新前に[旧識別子からの移行ガイド](docs/identifier-migration.md)をご確認ください。

公開版は [GitHub Releases](https://github.com/mizucopo/youtube-playlist-metadata-editor/releases) の Assets から、利用する端末に合うファイルをダウンロードしてください。

| 端末と起動手順                          | ファイル名の末尾         |
| --------------------------------------- | ------------------------ |
| [Mac（Apple Silicon）](#macos-での起動) | `-macos-arm64.zip`       |
| [Windows（x64）](#windows-での起動)     | `-windows-x64.zip`       |
| [Windows（ARM64）](#windows-での起動)   | `-windows-arm64.zip`     |
| [Linux（x86_64）](#linuxx86_64での起動) | `-linux-x86_64.AppImage` |

## 起動と Google 接続

お使いの端末の手順でアプリを起動し、[Google に接続](#google-に接続)します。

### macOS での起動

ZIP を展開し、`.app` を開きます。初回起動時に開発元を確認できないと表示された場合は、上記の GitHub Releases から入手したことを確認し、Apple の案内「[Mac でアプリを安全に開く](https://support.apple.com/ja-jp/102445)」を参照してください。

### Windows での起動

ZIP を展開し、`.exe` を開きます。起動には Microsoft Edge WebView2 Runtime が必要です。未インストールの場合は、[Microsoft の配布ページ](https://developer.microsoft.com/ja-jp/microsoft-edge/webview2/#download-section)にある「Evergreen ブートストラップ」からインストーラーを入手して実行してください。

### Linux（x86_64）での起動

Linux 版は Ubuntu 22.04 x86_64 でビルドしています。実行にはデスクトップセッションと WebKitGTK 4.1、GTK 3、D-Bus が必要です。Google への接続には、既定の Web ブラウザーと、GNOME Keyring などの Secret Service 対応の資格情報ストアが必要です。ログイン時にストアのロックを解除してください。

Ubuntu 22.04 では、AppImage を自分が書き込めるフォルダーに保存し、`playlist-editor.AppImage` に名前を変えてから、そのフォルダーで次の手順を実行します。

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 libdbus-1-3 xdg-utils libfuse2
chmod +x playlist-editor.AppImage
./playlist-editor.AppImage
```

### Google に接続

1. Google Cloud プロジェクトで YouTube Data API v3 を有効にし、OAuth の同意画面を設定します。テスト公開のプロジェクトでは、接続する Google アカウントをテストユーザーに追加します。[OAuth クライアントの作成手順](https://developers.google.com/identity/protocols/oauth2/native-app)
2. 「デスクトップ アプリ」タイプの OAuth クライアントを作成し、JSON をダウンロードします。
3. 起動したアプリの「Google に接続」から JSON を選択し、既定のブラウザーで編集するチャンネルへのアクセスを許可します。

接続をやり直すには、アプリの「Google に接続」で「キャンセル」を押すか、Esc キーを押します。ファイル選択中は先に選択画面を閉じ、ブラウザーで認証中はアプリに戻って操作してください。キャンセルしてもブラウザーのタブは閉じず、既存のアクセス許可や下書き、最終回の設定はそのままです。

OAuth クライアント情報と更新トークンは、macOS のキーチェーン、Windows の資格情報マネージャー、または Linux の Secret Service に保存します。再起動時は、保存した認証情報から同じチャンネルへの接続を復元します。通信できない場合や資格情報ストアがロックされている場合は、利用できる状態にして「復元を再試行」を押してください。認可が失効している場合は「Google に接続」から再ログインしてください。最終回の設定はアプリ内にプレイリストごとに保存します。

アプリを複数起動した場合は、1つのアプリが Google 接続を管理します。別のアプリに切り替えるには、接続を管理しているアプリを終了してから「復元を再試行」を押してください。

「接続を解除」では Google Cloud プロジェクトに付与した許可を取り消し、保存した認証情報、最終回の設定、未適用の下書きを消去します。解除にはインターネット接続が必要です。Google アカウント側で許可を取り消した場合も、認証情報の失効を確認できた時点でこれらのデータを消去します。[Google アカウントの接続管理](https://myaccount.google.com/connections)

## 編集と保存

Google に接続し、チャンネルが所有するプレイリストから編集対象を選びます。候補はプレイリスト名の一部を入力して絞り込めます。選択後に、必要なテンプレート行を `見出し：内容` の形式で選びます。「全件の下書きを作成」で概要欄の案を表示し、右側でタイトルと概要欄を編集できます。`{{前の動画}}` と `{{次の動画}}` は公開動画へのリンクに展開します。

YouTube Studio などでプレイリストの内容を変更した後は、同じ候補を選び直すと動画一覧を更新できます。

動画の公開状態の右にあるコピーアイコンで、その動画の短縮リンク（`https://youtu.be/動画ID`）をコピーできます。動画 ID を取得できなかった行にはアイコンが表示されません。

最終回が「指定なし」のときは、一覧末尾の「新規投稿の概要欄」の右にあるコピーアイコンで、生成された概要欄を改行ごとコピーできます。YouTube Studio で作成中の動画・ライブに貼り付けて使います。

「適用」または件数付きの一括適用ボタンで、タイトル・概要欄を保存します。読み込み後に YouTube 上で変更があった場合は最新の内容が表示されます。最新の内容を基準に下書きを見直し、再度適用してください。一括保存で失敗した項目は「再試行」で保存できます。

## バージョンの確認と更新

起動中のバージョンは、メイン画面の一番下の右側に表示されます。オフラインでも、Google に接続する前でも確認できます。

macOS ARM64 と Linux x86_64（AppImage）の対応版では、起動時に新しい安定版を確認します。未適用の下書きやテンプレートの編集がある間は案内を保留します。「更新して再起動」を選ぶと署名を確認して更新します。「あとで」や「このバージョンはスキップ」も選べます。Windows とアプリ内更新に対応していない旧版は手動で更新してください。

## ソースからの起動

ソースから起動する場合は、[.node-version](.node-version) と [rust-toolchain.toml](rust-toolchain.toml) の指定および OS ごとの開発依存を用意し、`npm install` と `npm run tauri dev` を実行します。[Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)
