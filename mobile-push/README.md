# Mobile signal notifications

The installable dashboard offers device-specific subscriptions for Pending, Triggered, Take Profit, Stop Loss, and Expired events, with optional pair and strategy filters. The app uses the public main dashboard feeds. A Take Profit or Stop Loss alert reflects a signal milestone in the dashboard.

iPhone and iPad users need iOS or iPadOS 16.4 or later. Add Realtouch to the Home Screen and open it from there before enabling notifications. On Android, open the installed dashboard and select **Notifications**.

## Service setup

Run `npm ci` and `npm test` in this directory. Package `index.mjs`, `events.mjs`, `package.json` and `node_modules` at the root of a zip. Upload it to a private S3 bucket in the deployment region. Deploy `template.yml` with the code bucket and key, an independently generated Web Push VAPID key pair, and IAM capability. Keep the private key in protected deployment parameters and reuse the same pair when updating the service.

Use the stack's `NotificationsUrl` output as the `endpoint` in `frontend/public/notification-config.json`. The value must be an HTTPS URL with the trailing slash. Publish the frontend assets, then verify permission, subscription, and background delivery on each platform. Turning alerts off removes that device's subscription.

The service checks the published snapshot and ledger every two minutes. Alert timing depends on when the dashboard publishes each event. The scheduled function reads public signal data and has access to its own subscriptions table. The public URL provides device registration, updates, and removal, with browser origin restrictions, validated push hosts, and ownership checks for existing subscriptions. The schedule is the entry point for sending notifications.
