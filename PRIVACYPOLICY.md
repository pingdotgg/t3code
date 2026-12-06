# T3CodeJP プライバシーポリシー

## 運営主体・問い合わせ先

運営・保守主体は **T3CodeJP メンテナ（YmSaki）** です。このポリシーは利用統計、診断情報、T3 Connect を通じた agent activity の送信を説明します。

お問い合わせは [GitHub Issues](https://github.com/YmSaki/t3codeJP/issues) へお寄せください。公開すべきでない脆弱性や機密性のあるセキュリティ報告には、リポジトリの [Security advisories](https://github.com/YmSaki/t3codeJP/security) をご利用ください。公開 Issue に認証情報や個人情報を記載しないでください。

## 本番の収集・保存方針

T3CodeJP メンテナは、専用の本番テレメトリー・利用分析収集エンドポイントを運用していません。利用統計は既定で無効で、既定の送信先もありません。利用者または管理者がセルフホストまたは第三者の送信先を明示的に設定して有効化しない限り、T3CodeJP メンテナによる利用統計の収集・保存はありません。

設定した送信先の運営者がデータを受信し、その方針・設定に従って保存・削除します。以下の診断、T3 Connect、任意のエクスポートは別々の経路です。各送信先の運営者、保存期間、削除方法は管理者に確認してください。送信停止だけでは受信済みデータは削除されません。

## 利用統計

利用統計は既定でオフです。設定の「一般 → テレメトリー」で切り替えられます。既定の設定対象では、設定が読み込まれていて編集権限がある接続済み環境の保存値を更新します。起動前に指定するサーバーの環境変数 `T3CODE_TELEMETRY_ENABLED` は保存値に優先します。管理ポリシーの `telemetry: false` は両方に優先し、送信を禁止します。

送信には、サーバーに送信先（`T3CODE_POSTHOG_HOST`）とキー（`T3CODE_POSTHOG_KEY`）の両方を設定する必要があります。どちらかが未設定または空欄の場合は送信されません。既定の送信先はありません。

有効かつ設定済みの場合、サーバーは設定先に利用イベントをまとめて送信します。内容には、アプリのバージョン、OS、リリースチャネル、利用機能、プロジェクト・スレッドの件数、プロバイダーと公開モデル名、推論強度、権限モード、処理結果、所要時間、取得できたトークン数（子 agent 分は別集計）が含まれます。イベントはハッシュ化したアカウントまたはインストール識別子で関連付けられます。サインイン時には T3 Connect・OpenAI・Claude のハッシュ化したアカウント識別子も送信し、接続端末ごとにランダムな識別子を送信します。

利用イベントにプロンプト、応答、ファイル内容、認証トークン、会話 ID、生のプロバイダーイベント、子 agent の出力は含まれません。

停止するには設定をオフにしてください。環境変数による有効化を止めるには `T3CODE_TELEMETRY_ENABLED=false` を指定してサーバーを再起動します。送信先またはキーを削除して再起動しても停止できます。

## Relay 接続の診断

サーバーとデスクトップの relay tracing は既定で無効です。起動前の `T3CODE_TELEMETRY_ENABLED=true` と exporter の設定が両方ある場合、T3 Connect の接続診断を Axiom に送信します。exporter はサーバーではビルドまたは環境、デスクトップではビルドから設定されます。接続時間、環境 ID、接続先マシン名が含まれることがあります。失敗した処理にはエラーメッセージやスタックトレースが含まれ、エラー文が処理中の値を引用する場合があります。

停止するには `T3CODE_TELEMETRY_ENABLED=false` を指定し、サーバー・デスクトップを再起動してください。管理ポリシーの `telemetry: false` でも禁止できます。OpenTelemetry SDK が無効な場合も送信しません。SDK の無効化フラグは `T3CODE_OTEL_SDK_DISABLED` が `OTEL_SDK_DISABLED` より優先し、前者が `false` の場合も同じです。

ブラウザー（CLI から開く場合を含む）では、tracing 設定済みビルドと保存された利用統計のオプトインが必要です。プライマリー環境があればその設定だけを使い、読み込み中またはオフなら送信しません。プライマリー環境がなければ、接続済み環境のいずれかの設定がオンの場合に有効になります。ブラウザーはサーバーの環境変数・管理ポリシーとは独立して保存設定を使うため、該当する環境の利用統計設定をオフにして停止してください。

## モバイルの診断

T3 Connect relay が設定されているモバイルでは、クラッシュ・エラー・起動の報告が既定で有効です。エラーメッセージ、スタックトレース、アプリのバージョン、端末モデル、OS バージョン、起動時間、インストールごとのランダムな ID を relay 経由で Axiom に送信します。スレッド、プロンプト、接続情報は含みませんが、エラー文が処理中の値を引用する場合があります。

停止するには「設定 → T3 Code について → 診断」の **Send crash reports** をオフにしてください。モバイルの relay 接続 tracing は現在無効で、利用者向けのオプトインはありません。このスイッチはクラッシュ・エラー・起動報告だけに適用されます。

## モバイル通知のためのホストの agent activity

T3 Connect が有効で、ホストの **Publish agent activity** がオンの場合、プロジェクト名・スレッド名、モデル名、活動状態、環境 ID・スレッド ID を T3 Connect relay に送信し、モバイル通知とライブアクティビティに使用します。

**利用統計のオプトアウトでは、この送信は止まりません。** ホストの「設定 → 共有とアクセス」で **Publish agent activity** をオフにして停止してください。T3 Connect 自体を使用しない場合はホストの T3 Connect 接続も切断してください。電話側で通知をオフにするだけでは、ホストからの送信は停止しません。

## 任意の診断エクスポート

利用者または管理者は「設定 → メンテナンス → 診断 → OpenTelemetry export」で、トレース・メトリクス・ログを独自の OTLP HTTP receiver に送る設定ができます。内容は有効な診断と signal によって異なり、エラー文に処理中の値が含まれる場合があります。送信先はサーバーから到達できる設定済み receiver です。**Test** と保存済み設定の確認では、疎通確認用の空の export を送ります。

停止するには各 signal の endpoint を削除し、対象サーバーを再起動してください。`T3CODE_OTLP_*_URL` や標準の `OTEL_EXPORTER_OTLP_*` 環境変数が保存値を上書きしている場合は、その環境変数の設定も解除してください。認証ヘッダー・プロトコルの設定を含む詳細は [テレメトリーガイド](docs/user/telemetry.md) を参照してください。

## English

### Operator and contact

The operator and maintainer is **T3CodeJP Maintainer / YmSaki**. This policy covers usage telemetry, diagnostics, and agent activity sent through T3 Connect.

Contact us through [GitHub Issues](https://github.com/YmSaki/t3codeJP/issues). Use the repository's [Security advisories](https://github.com/YmSaki/t3codeJP/security) for vulnerabilities or confidential security reports. Do not post credentials or personal information in public issues.

### Production collection and retention

T3CodeJP maintainers do **not** operate a dedicated production telemetry or analytics collection endpoint. Usage telemetry is disabled by default and has no default destination. There is no collection or retention of usage telemetry by T3CodeJP maintainers unless a user or administrator explicitly configures and enables a self-hosted or third-party destination.

The configured destination's operator receives data and governs retention and deletion through its policies and settings. Diagnostics, T3 Connect activity, and optional exports below are separate paths. Ask your administrator who operates each destination, how long it retains data, and how to request deletion. Stopping transmission does not delete data already received.

### Server usage telemetry

Usage telemetry is off by default. Change it under **Settings → General → Telemetry**. With the default settings scope, the toggle updates connected environments whose settings have loaded and that you may edit. The server's startup variable `T3CODE_TELEMETRY_ENABLED` overrides the saved preference; a managed policy with `telemetry: false` overrides both and blocks transmission.

The server needs both a destination (`T3CODE_POSTHOG_HOST`) and a key (`T3CODE_POSTHOG_KEY`) to send events. If either is missing or blank, the server sends no usage events. There is no default destination.

When enabled and configured, the server sends batches of usage events to that destination. Events include app version, OS, release channel, features used, project and thread counts, provider and public model names, reasoning effort, permission mode, outcomes, durations, and available token counts (child-agent usage is reported separately). Events use a hashed account or installation identifier. When signed in, hashed T3 Connect, OpenAI, and Claude account identifiers are also sent, along with a random identifier for each connected device.

Usage events exclude prompts, responses, file contents, authentication tokens, conversation IDs, raw provider events, and child-agent output.

To stop, turn the setting off. If enabled by environment, set `T3CODE_TELEMETRY_ENABLED=false` and restart the server. Removing the destination or key and restarting also stops usage events.

### Relay connection diagnostics

Server and desktop relay tracing is off by default. With both `T3CODE_TELEMETRY_ENABLED=true` before startup and a configured exporter, T3 Connect connection traces are sent to Axiom. The server exporter can be configured through its build or environment; desktop requires build configuration. Traces may include connection timings, environment IDs, and the connected machine's name. Failed spans may contain error messages and stack traces; error text may quote a value the app was handling.

Set `T3CODE_TELEMETRY_ENABLED=false` and restart the server and desktop app to stop. A managed policy with `telemetry: false` also blocks this path. Tracing stays off when the OpenTelemetry SDK is disabled. `T3CODE_OTEL_SDK_DISABLED` takes precedence over `OTEL_SDK_DISABLED`, even when the former is `false`.

Browser tracing, including browsers opened by the CLI, requires a tracing-configured build and saved telemetry opt-in. If a primary environment exists, only its preference counts; tracing stays off while it loads or is off. Without a primary environment, any connected environment's enabled preference can opt the browser in. The browser uses saved preferences independently of server environment variables and managed policy. Turn off the relevant environments' telemetry preferences to stop browser tracing.

### Mobile diagnostics

Mobile crash, error, and startup reporting is on by default when a T3 Connect relay is configured. Reports send error messages, stack traces, app version, device model, OS version, startup timings, and a random per-install ID through the relay to Axiom. They exclude threads, prompts, and connection details, but error text may quote a value the app was handling.

To stop, turn off **Send crash reports** under **Settings → About T3 Code → Diagnostics**. Mobile relay connection tracing currently stays off and has no user-facing opt-in. This switch applies only to crash, error, and startup reports.

### Host agent activity for mobile notifications

When T3 Connect is enabled and the host has **Publish agent activity** on, it sends project and thread titles, model names, activity status, environment IDs, and thread IDs to the T3 Connect relay for mobile notifications and live activities.

**Opting out of usage telemetry does not stop this path.** Turn off **Publish agent activity** under the host's **Settings → Sharing & access** to stop publishing. Disconnect the host from T3 Connect as well if you no longer use that service. Turning off notifications on a phone does not stop the host from publishing.

### Optional diagnostic exports

A user or administrator can configure an OTLP HTTP receiver for traces, metrics, and logs under **Settings → Maintenance → Diagnostics → OpenTelemetry export**. Contents depend on the enabled diagnostics and signal; errors may quote values the app was handling. Data goes to the configured receiver reachable from the server. **Test** and saved-endpoint checks send an empty export to check connectivity.

To stop, clear each signal's endpoint and restart the selected server. If `T3CODE_OTLP_*_URL` or standard `OTEL_EXPORTER_OTLP_*` environment variables override saved settings, remove those settings too. See the [telemetry guide](docs/user/telemetry.md) for authentication header and protocol configuration details.
