# OS 別の起動とソースからの実行

[README のインストール手順](../README.md#インストール)で、端末に合う配布物を選んでください。

## macOS

Homebrew で Tap の追加を求められた場合は `brew tap mizucopo/tap` を実行してからインストールを再試行します。信頼の確認を求められたら、[配布元の Cask](https://github.com/mizucopo/homebrew-tap/blob/main/Casks/youtube-playlist-metadata-editor.rb) を確認し、表示された `brew trust` の案内に従います。

ZIP を展開した場合は、中の `YouTube Playlist Metadata Editor.app` を開きます。開発元を確認できないと表示されたら、配布元を確認し、Apple の案内に従います。[Mac でアプリを安全に開く](https://support.apple.com/ja-jp/102445)

Homebrew で導入したアプリは、終了前に残したい下書きをコピーし、終了後に以下で更新します。ZIP で導入した場合は下の「アプリの更新画面と配布 ZIP の保存」を使えます。

```sh
brew update
brew upgrade --cask mizucopo/tap/youtube-playlist-metadata-editor
```

## Windows

展開した `.exe` を開きます。WebView2 Runtime が入っていない場合は、Microsoft の配布ページで「Evergreen ブートストラップ」を選んでインストールします。[Microsoft Edge WebView2 の配布ページ](https://developer.microsoft.com/ja-jp/microsoft-edge/webview2/#download-section)

## Linux

Linux 版のビルド環境は Ubuntu 22.04 x86_64 です。デスクトップセッションで動かします。Ubuntu 22.04 で起動に必要なパッケージは次のとおりです。

```sh
sudo apt update
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 libdbus-1-3 xdg-utils libfuse2
```

ZIP 内の AppImage を書き込み可能なフォルダーに展開します。同じデスクトップセッションの端末から実行します。以下は AppImage を `playlist-editor.AppImage` に改名した例です。

```sh
chmod +x playlist-editor.AppImage
./playlist-editor.AppImage
```

Google 接続に必要な既定のブラウザーと Secret Service は[接続の設定](google-connection.md#linux-の資格情報ストアを準備する)を参照してください。

## ソースから起動する

[Node.js の指定](../.node-version)、[Rust ツールチェーンの指定](../rust-toolchain.toml)、対象 OS の開発依存を用意します。リポジトリのルートで依存をインストールして、デスクトップアプリを開きます。[Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
npm run tauri -- dev
```

## 関連文書

- [アプリの更新画面と配布 ZIP の保存](tauri-updater.md)
