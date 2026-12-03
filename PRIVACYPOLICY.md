# T3CodeJP プライバシーポリシー

このポリシーでは、T3CodeJP のサーバーが送信する利用統計（テレメトリー）について説明します。

## 利用統計

利用統計は既定でオフです。設定の「一般 → テレメトリー」で切り替えられます。サーバーの環境変数 `T3CODE_TELEMETRY_ENABLED` は設定画面で保存した値に優先します。管理ポリシーで禁止されている場合は送信されません。

送信には、サーバーに送信先（`T3CODE_POSTHOG_HOST`）とキー（`T3CODE_POSTHOG_KEY`）の両方を設定する必要があります。どちらかが未設定または空欄の場合は送信されません。既定の送信先はありません。

有効な場合、サーバーは設定された送信先に利用イベントをまとめて送信します。イベントには、アプリのバージョンや OS、利用した機能、プロジェクトとスレッドの件数、プロバイダーと公開モデル、処理結果、所要時間、取得できたトークン数などが含まれます。イベントの関連付けには、取得できたインストール、アカウント、端末の識別子をハッシュ化して使います。利用イベントにプロンプト、応答、ファイルの内容、認証トークンは含まれません。

## English

This policy covers product usage telemetry sent by the T3CodeJP server.

Usage telemetry is off by default. You can change it under **Settings → General → Telemetry**. The server's `T3CODE_TELEMETRY_ENABLED` environment variable overrides the saved setting. A managed policy can block transmission.

The server needs both a destination (`T3CODE_POSTHOG_HOST`) and a key (`T3CODE_POSTHOG_KEY`) to send events. If either is missing or blank, the server sends no usage events. There is no default destination.

When enabled, the server sends batches of usage events to the configured destination. Events may include the app version and OS, features used, project and thread counts, provider and public model, outcomes, durations, and available token counts. The server uses hashed installation, account, and device identifiers to associate events when those identifiers are available. Usage events exclude prompts, responses, file contents, and authentication tokens.
