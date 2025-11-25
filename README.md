## Fixit Week Platform (AWS)

This repository turns the architecture described in [Fixits are good for the soul](https://lalitm.com/fixits-are-good-for-the-soul/) into a deployable AWS platform. It ingests GitHub activity, stores deduplicated fixit events, maintains a live leaderboard, and serves a dark-themed realtime UI where players can pick any quarter/year they’re interested in.

## Data flow

1. **POST /github-event**  
   Lambda validates the signature, derives labels/severity/story points from GitHub metadata, and writes enriched rows to `FixitEvents`.

2. **DynamoDB stream → Leaderboard updater Lambda**  
   Processes inserts, increments `points`/`bugsClosed`, records `lastEventTimestamp`, and publishes live updates over AppSync plus EventBridge.

3. **EventBridge → SNS notifications**  
   High-severity leaderboard updates fan out through the dedicated event bus into an SNS topic so any SNS subscriber can react in real time.

4. **GET /runs & admin mutations**  
   Organizers manage sprint metadata in the `FixitRuns` table through `/runs` endpoints secured with the optional `RunsAdminToken`. The leaderboard list response automatically joins this metadata.

5. **GET /leaderboard + /leaderboard/{fixitId}**  
   REST endpoints deliver aggregated standings per Fixit plus the catalog of available Fixit IDs for automation, dashboards, or the UI.

6. **Nightly snapshots + Static UI**  
   An EventBridge cron job writes leaderboard snapshots to S3 for analytics, while the `/frontend` app fetches the REST data and listens on the AppSync subscription for instant updates.

## Getting started

```bash
pnpm install # or npm install / yarn install
```

1. **Bootstrap CDK** (once per AWS account+region).

   ```bash
   npx cdk bootstrap aws://123456789012/eu-west-1
   ```

2. **Deploy the stack**. Provide:

   - `GitHubWebhookSecret` – shared secret used to sign webhook payloads

   ```bash
   npx cdk deploy --parameters GitHubWebhookSecret=super-secret
   ```

   Optional parameters:

   - `RunsAdminToken` – header value required for POST/PUT/DELETE `/runs` calls

## GitHub → Fixit ingestion

Use `.github/workflows/fixit-reporter.yml` as a template. Configure repository secrets/vars:

| Key/Var               | Description                                                                 |
| --------------------- | --------------------------------------------------------------------------- |
| `FIXIT_API_URL`       | Value of `HttpApiUrl` output                                                |
| `FIXIT_SHARED_SECRET` | Same secret passed to `GitHubWebhookSecret` parameter                       |
| `FIXIT_LABEL_NAME`    | (Optional) Label name that marks fixit work, defaults to `fixit` if omitted |

Any issue or pull request that should count toward the leaderboard must carry this label; otherwise the workflow exits early and the event is ignored.

The workflow posts the raw GitHub event payload (from `GITHUB_EVENT_PATH`) to `/github-event` and signs the body exactly like GitHub webhooks do, but only after verifying the issue/PR carries the configured fixit label. The ingestion Lambda:

- Validates the signature (if configured)
- Derives basic scoring (PR/issue opened & closed, merges, successful workflows, etc.)
- Builds the `fixitId` automatically from the event timestamp (`YEAR-Q#`)
- Writes to `FixitEvents` with `ConditionExpression` for idempotency
