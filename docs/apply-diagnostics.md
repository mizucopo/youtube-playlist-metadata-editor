# 個別適用の HTTP 応答を確認する

通常版は診断を出力しません。macOS で開発環境を用意し、リポジトリのルートで次のコマンドを実行します。通常版と診断版は Google 接続を共有します。未適用の下書きは終了すると消えるため、必要な内容をコピーしてから通常版を終了してください。「接続を解除」は不要です。

```sh
npm ci
npm run tauri -- build --bundles app --features apply-diagnostics
open -n --stdout "$PWD/src-tauri/target/apply.log" \
  "$PWD/src-tauri/target/release/bundle/macos/YouTube Playlist Metadata Editor.app"
```

1. 本人が保存を承認した動画で、タイトルは変えず、概要欄に差分があることを確認します。成功時には YouTube に反映されます。
2. 対象行の「適用」を一度だけ押します。競合があれば最新内容と差分を確認し、意図しない上書きはキャンセルします。
3. `src-tauri/target/apply.log` の `apply` で始まる行を確認します。`videos.list` は読み取り、`videos.update` は実際の更新リクエストです。最新内容と下書きが同じ場合や、競合確認をキャンセルした場合は、読み取りだけで終わります。更新で HTTP 412 が返ると、競合確認用の読み取りが続きます。

エラー時は [YouTube のエラー一覧](https://developers.google.com/youtube/data/reference/rest/v3/errors#videos_update) と照合します。`unknown` は値がないか、診断で許可したコード・項目名に一致しないことを表します。`field=body` だけでは、どの項目が拒否されたかまでは判断できません。診断結果を共有するときは、必要な処理名・HTTP ステータス・理由・項目名だけを抜き出してください。ログ全体や動画の内容、ID、認証情報、API の応答本文は共有しないでください。
