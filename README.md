# Discord イベント受付Bot

参加者は **#ようこそ** で希望する回に申請し、主催者は **#申請管理** で名簿と照合します。承認された人だけに、その回の **#お知らせ・#交流・#質問** や一般ボイスチャンネルが開きます。複数のイベントと複数のDiscordサーバーに対応しています。

[主催者向けガイド](https://kei23jp.github.io/discord-event-bot/guide.html) · [利用規約](https://kei23jp.github.io/discord-event-bot/terms.html) · [プライバシーポリシー](https://kei23jp.github.io/discord-event-bot/privacy.html)

## 主催者の操作（Cloudflare Workers版）

1. Botを導入したサーバーで管理者が `/setup` を実行し、「公開受付を作成・再確認」を押します。#ようこそ は初期状態では一般メンバー向けに読み取り専用です。既存の権限は再設定時も維持します。
2. **#イベント管理** で「イベントを追加」を選びます。公開概要と限定案内を分け、プレビューを確認します。日時は日本時間です。
3. 募集には **#ようこそ** への共通招待を使います。サーバーへの入室とイベントの承認は別です。既存の公開チャンネルも新規メンバーに見えるため、公開範囲を確認してください。
4. **#申請管理** で回ごとに承認・保留・却下を選びます。参加者は「状況確認」で結果を確認します。キャンセルと承認取消は対象回のロールだけを解除します。
5. 募集を止める場合は「受付終了」、専用チャンネルを運営限定に戻す場合は「アーカイブ」を使います。辞退やアーカイブだけでは記録は削除されません。

## 運営を分担する

- **チャンネルだけ共有する**　管理者がDiscordで必要な共通チャンネルにメンバーを個別追加します。閲覧できる情報を確認してください。Botでの管理権限は付きません。
- **担当する回の運営を任せる**　管理カードの「運営に招待」でメンバーを選びます。その回の運営用チャンネルと運営用VCに入れます。
- **全イベントの管理を任せる**　管理者が「【Bot管理】全体運営」を付与します。イベント編集・申請承認・完全削除もできるため、担当者を限定してください。

[権限に関するトラブル対応](https://kei23jp.github.io/discord-event-bot/guide.html#permissions) · [申請情報の取り扱い](https://kei23jp.github.io/discord-event-bot/privacy.html)

## Cloudflare Workersで運用する場合

[Workers版の導入・運用手順](worker/README.md) を参照してください。提供者がデプロイすると、主催者と参加者はDiscord内だけで操作できます。Python版の管理投稿の自動移行には対応していません。

## Python版を自分で稼働させる場合

Python 3.12 でテストしています。提供者が運用するBotを使う主催者は、以下の作業を行う必要はありません。

### Discordアプリの準備

[Developer Portal](https://discord.com/developers/applications) でアプリを作り、Guild Install を有効にします。スコープは `bot` と `applications.commands` です。Gateway を使うため Interactions Endpoint URL は空欄にします。特権インテントと Administrator 権限は不要です。通常の導入リンクを使う場合は Requires OAuth2 Code Grant を無効にし、第三者による追加を許す場合は Public Bot を有効にします。

- Botの基本権限はチャンネル管理、ロール管理、チャンネル閲覧、メッセージ送信、履歴閲覧、埋め込みリンク、リアクション追加、公開・非公開スレッド作成、スレッド内送信です。
- 個別招待には、Botと発行者の「招待を作成」権限も必要です。Botの最上位ロールを参加者ロールより上に配置します。
- 独自に提供する場合、運営者が利用規約、プライバシーポリシー、問い合わせ先と削除手順を用意します。公開前にDeveloper Portalと `DISCORD_PRIVACY_URL` に自分のポリシーのURLを設定します。

### セットアップ例（Windows PowerShell）

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m unittest -q
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
```

`.env` の `DISCORD_GUILD_ID` に試験用サーバーの数値IDを入れます。別アプリのトークンや環境変数が設定されていないことを確認してください。プロセスの環境変数が優先されます。トークンはホストのシークレット管理機能で設定するか、下記コマンドの非表示プロンプトに入力します。トークンや実際の設定ファイルを共有・コミットしないでください。

```powershell
.\.venv\Scripts\python.exe bot.py --check --prompt
.\.venv\Scripts\python.exe bot.py --public --prompt
```

接続確認後、2行目で単一サーバー用のBotが起動します。起動中に Discord で `/setup` を実行します。停止は Ctrl+C です。複数サーバー運用では単一用を停止し、`DISCORD_GUILD_IDS` に対象サーバーの数値IDをカンマ区切りで指定してから以下を実行します。

```powershell
.\.venv\Scripts\python.exe bot.py --multi --prompt
```

**複数サーバー用の `DISCORD_GUILD_IDS` が空欄の場合、Botが参加するすべてのサーバーが対象です。** このモードでは単数形の `DISCORD_GUILD_ID` は適用されません。各サーバーの管理者が初期設定します。同一Botは1プロセスだけ起動してください。

### Python版の保存と復旧

外部DBを使わず、サーバーごとの管理投稿、ロール、チャンネルを使って状態を復元します。管理パネル、イベント投稿、進行中の申請カードとチャンネルのトピックは復元に必要です。別のBot IDでは引き継げません。権限の不一致や記録の欠落で停止した場合は、原因を解消後に `/setup` で再読み込みし、必要に応じて「未完了の処理を再試行」を使います。削除した原本は自動復元できません。

- `python -m unittest -q` はDiscordに接続しない自動テストです。
- `welcome.py` は案内と権限を確認します。案内の更新には明示的に `--update-guide` を指定します。
- `trial.py` は試験用サーバーの情報を読んで、仮の参加者で権限の変化を検証します。`--invite` と `--probe` は実際に招待を作成するため注意してください。両ツールはローカルの `.env` を使います。
- `docs/` がGitHub Pagesの公開対象です。参加者情報、管理画面のスクリーンショット、個別招待URL、ログや認証情報を公開Issueに書き込まないでください。
