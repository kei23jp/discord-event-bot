# 独自のイベント受付Botを構築する

この手順では、あなたのDiscordアプリを、あなたのCloudflareアカウントで動かします。公式Botの接続先、設定、トークンは使用できません。運営を始めた後は、手元のPCを起動し続ける必要はありません。

## 1. 自分のDiscordアプリを準備する

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作成し、Application IDを控えます。初回はInteractions Endpoint URLを空欄にします。後で接続ツールが設定します。
2. サーバーへのインストールを有効にし、スコープに `bot` と `applications.commands` を指定します。通常のBot招待ではRequires OAuth2 Code Grantをオフにします。
3. Botにチャンネル管理、ロール管理、チャンネル閲覧、メッセージ送信、履歴閲覧、埋め込みリンク、ファイル添付、リアクション追加、公開・非公開スレッド作成、スレッド内送信、ボイスチャンネルへの接続・発言を許可します。個別招待には「招待を作成」も必要です。管理者権限と特権インテントは不要です。
4. 自分の検証用Discordサーバーに追加し、Botのロールを管理対象のロールより上にします。開発者モードでサーバーIDをコピーします。まずは新しいサーバー1件で確認してください。
5. 自分の利用規約、プライバシーポリシー、問い合わせ先を準備します。公式Botの規約や窓口は適用されません。

## 2. 設定を手元だけに作る

リポジトリを自分のアカウントにフォークしてクローンします。Node.js 22以降とnpmを用意してください。以下はリポジトリ直下から実行するWindows PowerShellの例です。

```powershell
Set-Location worker
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
npm.cmd run init:config
```

生成された `wrangler.pilot.json` を手元で編集します。既にある設定は上書きされません。公開用の `wrangler.json` には個別の値を書かないでください。

| 項目 | 入力内容 |
| --- | --- |
| `name` | 自分のWorkerの名前。小文字の英数字とハイフンを使用 |
| `vars.APP_ID` | 自分のDiscordアプリのApplication ID。数字を文字列で指定 |
| `vars.GUILDS` | 初回は対象サーバー1件のID。数字を文字列で指定 |
| `vars.PRIVACY_URL` | 自分のプライバシーポリシーのHTTPS URLを追加 |
| `vars.PILOT_NAME` | 必要なら照合用のDiscordサーバー名を追加 |

Botトークン、APIトークン、秘密鍵は設定ファイルやコミットに入れないでください。公開Issueやチャットにも貼らないでください。

## 3. 自分のWorkerを作成する

自分のCloudflareアカウントでログインします。複数アカウントがある場合は対象を確認してください。

```powershell
npx.cmd wrangler login
npx.cmd wrangler whoami
npx.cmd wrangler deploy --dry-run --config wrangler.pilot.json
npx.cmd wrangler deploy --config wrangler.pilot.json
```

表示された自分のWorkerのHTTPS URLの末尾に `/interactions` を付けます。下のサンプルのホスト名を必ず自分のものに置き換えます。

```powershell
Set-Content -Encoding ascii ready.local.txt 'https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/interactions'
.\connect.ps1
```

接続画面で自分のアプリとサーバーのIDを確認し、そのアプリのBotトークンを入力します。ツールはDiscordアプリとサーバーを照合し、`DISCORD_TOKEN` と `DISCORD_PUBLIC_KEY` をCloudflareのシークレットに登録します。続いてDiscordの署名確認と管理者用の `/setup` コマンドの登録を行います。結果は手元の `connection.local.txt` で確認できます。別の接続先が登録済みの場合は自動変更しません。

Discordで管理者が `/setup` →「公開受付を作成・再確認」を実行します。動作確認には「運営限定でテスト」を使用できます。通常の更新で接続ツールを再実行する必要はありません。

## 4. テスト後に自動配信する

自分のフォークと自分のWorkerだけを接続します。GitHub Actionsはコードの検証専用です。GitHubにCloudflareのアカウントID、Worker名、トークン、Discordの設定を登録する必要はありません。

1. CloudflareのWorkers & Pagesで作成済みのWorkerを選び、Settings → Builds → Connect から自分のGitHubリポジトリだけを許可します。
2. 下の値を設定し、プレビューと本番以外のブランチのビルドは無効にします。設定を終えるまでプッシュを控えてください。
3. Cloudflareの「アカウント API トークン」でカスタムポリシーを作成します。「指定された Workers」で自分のBot用Workerを1件だけ選び、Individual Workers の Editor のみを許可します。発行した値は対象Workerの「設定 → ビルド」で、暗号化したビルド用シークレットに登録します。Workerの実行時変数には入れません。
4. Workers Buildsが自動作成したユーザー用トークンは、プロフィールの「API トークン」で対象を確認し、他用途と共有せず編集権限を外します。全Workerの編集権限を残すとビルド全体の権限を限定できません。配信処理は専用シークレットがない場合に停止します。
5. `main` に変更を反映し、Cloudflareでビルドの結果と稼働バージョンのコミットを確認します。既存の自動配信環境を更新する場合も先に手順3と4を済ませてください。

| ビルド項目 | 値 |
| --- | --- |
| 本番ブランチ | `main` |
| ルートディレクトリ | `worker` |
| ビルドコマンド | `npm ci --ignore-scripts --no-audit --no-fund` |
| デプロイコマンド | `npm run deploy` |
| ビルド変数 | `DEPLOY_WORKER_NAME` に自分のWorker名を設定 |
| ビルド用シークレット | `DEPLOY_WORKER_TOKEN` に対象Worker専用のアカウントAPIトークンを設定 |
| Node.js | `worker/.node-version` で指定 |

GitHub Actionsはプルリクエストと `main` の更新でテストとビルド検証を行います。Cloudflareは同じコミットを独立にテストし、成功したときだけWranglerを実行します。テスト失敗時や配信先の不一致時は、そのビルドから配信しません。GitHub側の結果を待つ方式ではありません。信頼できる変更だけを `main` に取り込んでください。

自動配信は既存の実行時変数とシークレットを維持します。初回の設定と本番の変更は自分のCloudflare側で管理してください。設定変更後に古いローカル設定で手動配信すると値が戻ることがあります。複数サーバーに広げる場合は各サーバーにBotと管理者用コマンドを登録し、実行時の `GUILDS` に許可するIDだけをカンマ区切りで指定します。

[Workerごとの権限](https://developers.cloudflare.com/workers/authorization/) · [Workers Buildsの設定](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) · [Discordの署名確認](https://docs.discord.com/developers/interactions/overview) · [MITライセンス](../LICENSE)
