# コントリビュート

T3CodeJP は [T3 Code](https://github.com/pingdotgg/t3code) のフォークです。メンテナは YmSaki と
r-fallingstar です。このページはこのフォークでの開発の進め方をまとめたものです。上流 T3 Code へ
報告や貢献をする場合は、上流の
[CONTRIBUTING.md](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md) に従ってください。

## 外部からの PR

このフォークは外部からの PR を想定していません。運用やレビューで外部 PR を考慮する必要はありません。

## 不具合と課題

このフォークの不具合、要望、開発課題は [Issues](https://github.com/YmSaki/t3codeJP/issues) で扱います。
バグ報告、要望、ドキュメント、質問のテンプレートから選んで作成してください。

メンテナが Issue を作るときは、利用者への影響と緊急度から `priority:*` ラベルを1つ、検証までの作業量
から `size:*` ラベルを1つ選んで付けます。

## 設計と実装のルール

コードを変更する前に [AGENTS.md](AGENTS.md) を読んでください。特に次の内容が適用されます。

- ハードルール H1〜H6
- 設計に関わる変更の前に合意を取る [Design Gate](AGENTS.md#design-gate)
- 設計・実装・レビューの前に読む[必読ドキュメント](AGENTS.md#required-reading)

<a id="one-problem"></a>

## PR

- 専用ブランチで作業し、実装や検証が終わるまではドラフト PR にします。作業が完了してレビューを
  待つ段階で Ready にします。1コミットで完了する作業は最初から Ready で構いません。
- 1つの PR は、単独でレビューできるひとまとまりの成果に絞ります。その成果に必要な contracts、
  server、クライアント、テスト、ドキュメントの変更はすべて同じ PR に含めます。
- タイトルは平易な Conventional Commits 形式にします。例: `fix(web): new threads no longer spike CPU`
- 本文には問題を1〜2文で書き、続けて直し方を書きます。最後に作業したモデルとハーネスを書きます。

<a id="verification"></a>

## 動作の確認

- push 前に `vp run check:changed` を実行します。
- 変更した振る舞いを、失敗しうる最も低い層のテストで証明します。詳しくは
  [Testing](docs/internals/testing.md) と [AGENTS.md の Verifying](AGENTS.md#verifying) を参照して
  ください。
- PR には、何をどう確認し、何が観測されたかを書きます。「テストが通った」だけでは証拠になりません。
- UI の変更には変更前後のスクリーンショットを付けます。動きやタイミングの変更には短い動画を付けます。
  証拠は PR にアップロードし、リポジトリにはコミットしません。

## マージ

現在の HEAD に対するレビューが [Merge review](AGENTS.md#merge-review) の Accept 判定に達したら、
`main` にマージします。チェックが通っただけではレビューになりません。

## セットアップ

[開発手順](docs/operations/development.md#first-checkout)を参照してください。
