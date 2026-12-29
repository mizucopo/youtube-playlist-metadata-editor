# 変更管理とリリース

Issue の確認から PR の検証、配布までの手順です。作業範囲と検証条件を確認してから変更し、品質検証と公開判断を分けます。

## 文書索引

- [Issue の運用と着手条件](agents/issue-tracker.md)
  - [Issue と PR のラベルの用途](agents/triage-labels.md)
- [エージェントの作業指針](../AGENTS.md)
  - [用語と設計資料の扱い](agents/domain.md)
  - [README と詳細文書の書き方](agents/readme.md)
  - [作業範囲から選ぶ Codex スキル](agents/skills.md)
- [PR の運用とリリース分類](../CONTRIBUTING.md)
  - [コミットの形式と手順](agents/commits.md)
  - [既存コミットから PR を作成する手順](agents/create-pr.md)
  - [PR 本文のひな形](../.github/pull_request_template.md)
  - [必須 CI と Codex レビューの確認](agents/codex-review.md)
- [採番・公開と失敗時の復旧](release.md)
  - [対応 OS 向け配布物の構成](native-distribution-configuration.md)
  - [Homebrew Tap への公開通知](homebrew-tap-notification.md)
