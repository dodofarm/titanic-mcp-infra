# titanic-mcp-infra

AWS CDK infrastructure for the [Titanic MCP server](https://github.com/dodofarm/titanic-mcp). The server lets AI agents from other teams query the Titanic dataset over the Model Context Protocol (MCP). This repository deploys it to AWS behind OAuth 2.0, WAF and alarms, and runs the pipelines that release it.

The pipeline design is adapted from my open-source repositories [bergschacht-public](https://github.com/feuerstein-org/bergschacht-public) (this CDK layout) and [seilbahn](https://github.com/feuerstein-org/seilbahn) (the reusable GitHub Actions workflows that the app repository calls).

## Architecture

```text
 Consuming team's agent
   │
   │ 1. POST /oauth2/token  (client ID + secret, grant_type=client_credentials)
   ├──────────────────────────────────────────► Cognito user pool  titanic-mcp-<env>
   │ ◄──── access token with scope titanic-mcp/read
   │
   │ 2. POST https://titanic-mcp.dodofarm.net/mcp   Authorization: Bearer <token>
   ▼
 Route 53 alias record
   ▼
 API Gateway REST API, regional, custom domain (TLS 1.3 only)
   │  WAF web ACL: IP reputation, rate limit per IP, known bad inputs, common rules
   │  Cognito authorizer: requires scope titanic-mcp/read, else 401 + WWW-Authenticate
   │  Stage throttling, access logs, X-Ray
   ▼
 Lambda function, arm64 container image from ECR repository "artifacts"
   │  Lambda Web Adapter ──► uvicorn :8000 ──► MCP server ──► titanic.db (read-only, in the image)
   │  JSON logs ──► CloudWatch
   ▼
 CloudWatch alarms ──► SNS alert topic titanic-mcp-alerts-<env>
```

| Environment | MCP endpoint                                 | Token endpoint                                                                            |
| ----------- | -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Prod        | `https://titanic-mcp.dodofarm.net/mcp`       | `https://titanic-mcp-prod-021869131512.auth.eu-central-1.amazoncognito.com/oauth2/token`  |
| Stage       | `https://titanic-mcp-stage.dodofarm.net/mcp` | `https://titanic-mcp-stage-021869131512.auth.eu-central-1.amazoncognito.com/oauth2/token` |

### Stacks

| CloudFormation stack                          | Deployed by                        | Contents                                                                                               |
| --------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `SharedKmsKey`                                | You, once                          | KMS key `alias/cicd-shared` for pipeline artifacts and ECR images                                      |
| `InfrastructurePipeline`                      | You, once. Then it updates itself. | CodePipeline `TitanicMcpInfrastructurePipeline`                                                        |
| `ProductionPipeline`                          | You, once. Then it updates itself. | CodePipeline `TitanicMcpProductionPipeline`                                                            |
| `Cicd-Ecr`                                    | Infrastructure pipeline            | ECR repository `artifacts`: immutable tags, scan on push, KMS, keeps the last 30 images                |
| `Cicd-GitHubOIDCProvider`                     | Infrastructure pipeline            | GitHub OIDC provider                                                                                   |
| `Cicd-TitanicMcpGitHubActions`                | Infrastructure pipeline            | Role for the app repo to push images                                                                   |
| `Cicd-TitanicMcpInfra{Dev,Prod}GitHubActions` | Infrastructure pipeline            | Roles for this repo's workflows: synth and diff (`dev`), trigger the pipelines (`prod`)                |
| `Cicd-AlertTopic`                             | Infrastructure pipeline            | SNS topic for ECR scan findings                                                                        |
| `Stage-AlertTopic`, `Prod-AlertTopic`         | Production pipeline                | SNS topic for the environment's alarms                                                                 |
| `Stage-McpServer`, `Prod-McpServer`           | Production pipeline                | Cognito, Lambda, API Gateway, custom domain, WAF and alarms (`lib/infrastructure/mcp-server-stack.ts`) |

## Design decisions

### Hosting: API Gateway and Lambda

The server is stateless and answers each JSON-RPC request with one JSON response, so a request-response platform fits. The alternatives:

- **AgentCore Runtime.** It runs MCP servers with a microVM per session. That isolation is for stateful agents. This server is stateless and read-only, so a session microVM adds cost and nothing else.
- **AgentCore Gateway.** It puts many tools and MCP servers behind one endpoint with tool search and outbound credential handling. Move to it when the teams run several MCP servers and want one catalog, or when a tool needs to call other APIs with the caller's credentials. The container already follows the AgentCore contract (port 8000, `POST /mcp`, `GET /ping`), so the Gateway can front it without code changes.
- **ECS Fargate.** Tasks run and cost money while idle, and they need a VPC and a load balancer. The database is a 68 KB read-only file in the image, so no shared state requires a long-running process.
- **CloudFront.** Every request is an authenticated `POST` with nothing to cache, and the callers are in one region. WAF attaches to the regional API stage directly.

API Gateway REST API instead of HTTP API, because only the REST API supports WAF, a Cognito authorizer that checks scopes, and per-stage throttling together.

Lambda Web Adapter runs the same uvicorn server in Lambda that runs locally with `docker run`, so there is one image and no Lambda-specific handler code.

### Accounts: one account, Stage next to Prod

The challenge provides one AWS account. Both environments live in it, so every physical name contains the environment: user pools, Cognito domains, functions, log groups, web ACLs, topics and alarms. The costs of this choice:

- Stage and Prod share the account's Lambda concurrency. The API throttling in `lib/config/constants.ts` splits it between them.
- A Stage deployment runs with the same CloudFormation execution role as Prod. A Stage bug can reach Prod resources.

To move Prod to its own account, bootstrap that account with `--trust 021869131512`, pass its account ID to the `Prod` stage, and let that account pull from ECR and decrypt with the KMS key.

### Auth: Cognito client credentials, checked at the gateway

Each consuming team gets one Cognito app client with a secret and the client-credentials grant. Revoking a team means deleting one client. API Gateway validates the token and the `titanic-mcp/read` scope before the request reaches Lambda, so the server does not validate tokens again. The Lambda resource policy allows only this API's stage to invoke the function.

The user pool has no users. Password policy, MFA and threat protection protect user sign-ins, so the stack suppresses the cdk-nag findings for them with that reason.

On a missing or invalid token, API Gateway returns `401` with `WWW-Authenticate: Bearer`. There is no protected resource metadata route, so clients get the token URL from the platform team.

### API Gateway details

- `ANY /mcp` instead of `POST /mcp`. The MCP transport lets clients send `GET` and `DELETE` to the endpoint. The stateless server answers those with `405`, and API Gateway would answer with `403` for a method it does not know.
- The default `execute-api` endpoint stays on. It serves the same stage, so the authorizer, WAF and throttling apply there too. It uses the default TLS 1.2 policy instead of the custom domain's TLS 1.3 policy. Clients use the custom domain.
- The Lambda timeout is 25 seconds. That is below the 29-second integration timeout, so Lambda records the timeout instead of API Gateway returning a bare `504`.
- Execution logging is off, because it needs an account-wide API Gateway role. The access log writes one JSON line per request with the source IP, method, path, status, latency, error message, the caller's Cognito `clientId` and the `requestId`. The `requestId` matches `request_id` in the server's tool call logs.

### WAF rules

The web ACL has four rules: the Amazon IP reputation list, a block for any IP that sends more than 600 requests in 5 minutes, the known-bad-inputs rule group and the common rule group. It has no SQL injection rule group, because the `run_query` tool accepts SQL by design. The server's SQL guard enforces read-only access instead.

### Releases: a committed version manifest

`version-manifests/latest.json` lists the image that deploys. A git commit of this repository therefore fixes the whole deployed set, so pinning and rollback are git operations. The production pipeline deploys Stage, calls the deployed server, waits for approval and deploys the same commit to Prod.

## Deployment flow

```text
push to titanic-mcp (version bump)
  └─► seilbahn deploy workflow
        ├─► builds the linux/arm64 image and pushes it to ECR "artifacts"
        └─► commits the new image to version-manifests/latest.json in this repo

push to titanic-mcp-infra (code change or manifest commit)
  └─► .github/workflows/deploy.yml
        ├─► cdk synth, compares template checksums with the previous run
        ├─► infrastructure templates changed ─► TitanicMcpInfrastructurePipeline
        │       Synth ─► SelfMutate ─► Cicd stage
        └─► application templates changed ─► TitanicMcpProductionPipeline
                Synth ─► SelfMutate ─► Stage ─► smoke test ─► approval ─► Prod ─► smoke test
```

Both pipelines read this repository through the CodeConnections connection in `lib/config/constants.ts`. `deploy.yml` starts them, so a push that changes nothing in the templates deploys nothing.

The smoke test runs in CodeBuild after each environment deploys. It reads the `smoke-test` client secret, gets a token, and calls the `describe_schema` tool. It fails unless the response is HTTP `200` with a `result` whose `isError` is not `true`. Its role may call `cognito-idp:DescribeUserPoolClient` only on the user pool tagged with its own environment.

## Work on this repository

[Install mise](https://mise.jdx.dev/getting-started.html), then install the dependencies and pre-commit hooks:

```bash
mise trust
mise run install
```

| Task                                | What it does                                                           |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `mise run test`                     | Type-check, then run the vitest suite with an 80 percent coverage gate |
| `mise run pre-commit`               | Prettier, ESLint, `tsc` and the manifest schema check                  |
| `mise run synth -- [stacks]`        | Synthesize, `**` for every stack by default                            |
| `mise run diff -- [stacks]`         | Compare with what is deployed                                          |
| `mise run deploy -- <stacks>`       | Deploy with `AWS_PROFILE=pers` and `AWS_REGION=eu-central-1`           |
| `mise run pin` and `mise run unpin` | Pin an image version, see [Pin and roll back](#pin-and-roll-back)      |

Synth reads the image from `version-manifests/latest.json` and the KMS key ID from `cdk.context.json`. With both committed, synth needs no AWS credentials. Every synth runs the cdk-nag `AwsSolutions` checks, and an unsuppressed finding fails it.

## First-time setup

### Prerequisites

1. CDK is bootstrapped in `021869131512`, `eu-central-1`.
2. A CodeConnections connection to GitHub exists, and its ARN is `githubConnectionArn` in `lib/config/constants.ts`. The AWS Connector GitHub app can read this repository.
3. Both repositories have the GitHub environments `dev` and `prod`.
4. A GitHub App with **Contents: read and write** is installed on `titanic-mcp-infra`. The app repo uses it to commit manifest updates. If you protect `main`, let the app push to it.
5. The GitHub variables below are set.

### GitHub variables

`titanic-mcp-infra` needs these repository variables and no secrets:

| Variable                  | Value                              |
| ------------------------- | ---------------------------------- |
| `CICD_ACCOUNT_ID`         | `021869131512`                     |
| `AWS_REGION`              | `eu-central-1`                     |
| `INFRA_CDK_PIPELINE_NAME` | `TitanicMcpInfrastructurePipeline` |
| `PROD_CDK_PIPELINE_NAME`  | `TitanicMcpProductionPipeline`     |

`titanic-mcp` needs these for the seilbahn deploy workflow:

| Variable or secret         | Where                       | Value                         |
| -------------------------- | --------------------------- | ----------------------------- |
| `CICD_ACCOUNT_ID`          | Repository variable         | `021869131512`                |
| `AWS_REGION`               | Repository variable         | `eu-central-1`                |
| `ECR_REPOSITORY_NAME`      | Repository variable         | `artifacts`                   |
| `CDK_REPO_OWNER`           | Repository variable         | `dodofarm`                    |
| `CDK_REPO_NAME`            | Repository variable         | `titanic-mcp-infra`           |
| `CDK_REPO_CLIENT_ID`       | `prod` environment variable | Client ID of the GitHub App   |
| `CDK_REPO_APP_PRIVATE_KEY` | `prod` environment secret   | Private key of the GitHub App |

The app ships only an image, so it needs no `LAMBDA_S3_BUCKET_NAME`. It has no private dependencies, so it needs no `DEPS_CLIENT_ID` or `DEPS_APP_PRIVATE_KEY`.

### First deployment

The MCP server stack needs an image from the version manifest, and the image needs the ECR repository and roles that the infrastructure pipeline creates. The context flag `skipMcpServer=true` breaks that loop. It leaves the MCP server stack out of the synth and prints a warning. The infrastructure pipeline always synthesizes with it, because it never deploys the application stages. Use the flag locally only before the first image exists.

1. Push this repository to `dodofarm/titanic-mcp-infra`. The workflow runs of this push fail, because the GitHub roles do not exist yet.
2. Deploy the KMS key and the infrastructure pipeline from your machine. If CDK asks for a newer bootstrap version, run `cdk bootstrap` first.
   1. Deploy the key:

      ```bash
      mise run deploy -- SharedKmsKey -c skipMcpServer=true
      ```

   2. Synthesize once. Synth looks up the new key and records its ID in `cdk.context.json`:

      ```bash
      AWS_PROFILE=pers AWS_REGION=eu-central-1 mise run synth -- InfrastructurePipeline -c skipMcpServer=true
      ```

   3. Commit `cdk.context.json` and push it. The pipelines cannot do lookups, so their synth needs this file.
   4. Deploy the infrastructure pipeline:

      ```bash
      mise run deploy -- InfrastructurePipeline -c skipMcpServer=true
      ```

3. The infrastructure pipeline starts on creation. It creates the ECR repository, the GitHub OIDC provider and the GitHub roles. Wait until `TitanicMcpInfrastructurePipeline` succeeds.
4. Push the app repository. seilbahn publishes the image and commits it to `version-manifests/latest.json` here. The deploy workflow run for that commit fails at **Trigger Production Pipeline**, because the pipeline does not exist yet.
5. Pull, then deploy the production pipeline from your machine:

   ```bash
   git pull
   ```

   ```bash
   mise run deploy -- ProductionPipeline
   ```

6. The production pipeline deploys `Stage`, runs the smoke test and waits at **PromoteToProd**. Approve it in the CodePipeline console. The pipeline then deploys `Prod` and runs the smoke test again.

From then on, pushes to either repository release through the pipelines.

## Operate the service

### Read the stack outputs

Each `McpServer` stack outputs the MCP URL, the token URL, the user pool ID, the smoke-test client ID and the default `execute-api` URL:

```bash
aws cloudformation describe-stacks --stack-name Prod-McpServer --query "Stacks[0].Outputs" --output table
```

### Add a consuming team

1. Add the team's client name to `mcpClientNames` in `lib/config/constants.ts`, for example `analytics-team`.
2. Commit and push. The production pipeline creates the client in Stage, then in Prod after approval.
3. Look up the client ID and secret in the Prod user pool:

   ```bash
   aws cognito-idp list-user-pool-clients --user-pool-id <user-pool-id> --query "UserPoolClients[?ClientName=='analytics-team'].ClientId" --output text
   ```

   ```bash
   aws cognito-idp describe-user-pool-client --user-pool-id <user-pool-id> --client-id <client-id> --query UserPoolClient.ClientSecret --output text
   ```

4. Send the team the client ID, the secret, the token URL, the MCP URL and the scope `titanic-mcp/read` through a channel that is safe for secrets.

The team gets a token with the client-credentials grant and reuses it until it expires after 60 minutes:

```bash
curl -sS -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials -d scope=titanic-mcp/read "$TOKEN_URL"
```

To remove a team, delete its name from `mcpClientNames` and push. CloudFormation deletes the client, and its tokens stop working when they expire.

### Rotate a team's secret

A Cognito app client can have two active secrets, so a team can switch without downtime.

1. Add a second secret. Cognito returns the new `ClientSecretValue` and its `ClientSecretId`:

   ```bash
   aws cognito-idp add-user-pool-client-secret --user-pool-id <user-pool-id> --client-id <client-id>
   ```

2. Send the new secret to the team and wait until they use it.
3. Find the old secret's ID and delete it:

   ```bash
   aws cognito-idp list-user-pool-client-secrets --user-pool-id <user-pool-id> --client-id <client-id>
   ```

   ```bash
   aws cognito-idp delete-user-pool-client-secret --user-pool-id <user-pool-id> --client-id <client-id> --client-secret-id <old-secret-id>
   ```

Do not rotate the `smoke-test` client this way. The smoke test reads its secret with `DescribeUserPoolClient`, which returns only the secret that Cognito created with the client. That secret never leaves the pipeline.

### Receive alerts

The alarms publish to `titanic-mcp-alerts-<env>`, and ECR scan findings to `titanic-mcp-alerts-cicd`. The topics have no subscriptions. Subscribe an address, and confirm the email that SNS sends:

```bash
aws sns subscribe --topic-arn arn:aws:sns:eu-central-1:021869131512:titanic-mcp-alerts-prod --protocol email --notification-endpoint <address>
```

| Alarm                                  | Fires when                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `titanic-mcp-<env>-api-5xx-rate`       | More than 5 percent of requests return `5XX` in 2 of 3 five-minute periods |
| `titanic-mcp-<env>-api-latency-p99`    | p99 latency is above 10 seconds in 2 of 3 five-minute periods              |
| `titanic-mcp-<env>-function-errors`    | The function fails or times out at least once in five minutes              |
| `titanic-mcp-<env>-function-throttles` | Lambda throttles at least one request in five minutes                      |

Logs are in `/aws/lambda/titanic-mcp-<env>` and `/aws/apigateway/titanic-mcp-<env>`. Tool errors have no alarm. Most of them are agents sending invalid SQL, which the agent fixes itself.

### Raise the throttling limits

The account allows 10 concurrent Lambda executions until the quota increase arrives. The burst limits in `apiThrottling` (`lib/config/constants.ts`) add up to 10, so most excess requests get `429` from API Gateway. A burst limit is not a concurrency limit, though. Cold starts or slow queries can still need more than 10 executions at once, and then Lambda throttles and the throttles alarm fires. After the quota increase, raise `apiThrottling` and push.

### Pin and roll back

Each manifest entry has `latest`, which seilbahn advances on every release, and an optional `pinned` block, which deploys instead of `latest` and which seilbahn never touches.

To keep the current image while the app repository keeps releasing:

```bash
mise run pin -- titanic-mcp titanic-mcp images titanic-mcp "1.3.0 breaks the schema tool"
```

The task copies `latest` into `pinned` and records the reason. Commit and push to deploy. To pin an older version, copy its block from `git log -p version-manifests/latest.json` into `pinned` by hand.

To deploy `latest` again:

```bash
mise run unpin -- titanic-mcp titanic-mcp images titanic-mcp
```

Other ways to roll back:

- To restore an earlier set of versions, `git revert` the manifest commits. The pipeline deploys `main`, so infrastructure changes merged since then deploy too.
- To redeploy what ran before, roll a stage back to an earlier successful execution in the CodePipeline console.
- To start a pipeline without a change, run `deploy.yml` with `workflow_dispatch` and pick `infra`, `prod` or `all`.

ECR keeps the last 30 images. To rebuild an older image that aged out, rerun that version's deploy workflow in the app repository. It rebuilds the image without moving the manifest.

### Tear down everything

Run these commands with credentials for account `021869131512` in `eu-central-1`. Stop pushing to both repositories first, so that no workflow starts a pipeline while you delete it.

1. Note the ID of the KMS key. The key outlives its stack, but its alias does not:

   ```bash
   aws kms describe-key --key-id alias/cicd-shared --query KeyMetadata.KeyId --output text
   ```

2. Delete the stacks in this order. A stack can use resources from stacks later in the list, but never from earlier ones:

   ```bash
   for stack in Prod-McpServer Stage-McpServer Prod-AlertTopic Stage-AlertTopic ProductionPipeline \
   	Cicd-TitanicMcpGitHubActions Cicd-TitanicMcpInfraDevGitHubActions Cicd-TitanicMcpInfraProdGitHubActions \
   	Cicd-Ecr Cicd-AlertTopic Cicd-GitHubOIDCProvider InfrastructurePipeline SharedKmsKey; do
   	aws cloudformation delete-stack --stack-name "$stack"
   	aws cloudformation wait stack-delete-complete --stack-name "$stack"
   done
   ```

3. Delete the resources that the stacks retain. Look up the ID of the Prod user pool first:

   ```bash
   aws cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='titanic-mcp-prod'].Id" --output text
   ```

   ```bash
   aws cognito-idp delete-user-pool --user-pool-id <user-pool-id>
   ```

   ```bash
   aws logs delete-log-group --log-group-name /aws/lambda/titanic-mcp-prod
   ```

   ```bash
   aws logs delete-log-group --log-group-name /aws/apigateway/titanic-mcp-prod
   ```

   ```bash
   aws ecr delete-repository --repository-name artifacts --force
   ```

   ```bash
   aws kms schedule-key-deletion --key-id <key-id> --pending-window-in-days 7
   ```

4. Delete what no stack owns:
   - CodeBuild writes its logs to log groups under `/aws/codebuild/`. List them with `aws logs describe-log-groups --log-group-name-prefix /aws/codebuild/` and delete the ones that belong to the two pipelines.
   - ACM adds a `CNAME` validation record for each hostname to the `dodofarm.net` hosted zone. Delete the records whose names start with `_` and end in `titanic-mcp.dodofarm.net` or `titanic-mcp-stage.dodofarm.net`, if they are still there.
   - The CodeConnections connection and the GitHub App are not part of any stack. Delete them if nothing else uses them.

The CDK bootstrap stack `CDKToolkit` stays. Other CDK apps in this account and region may use it.

## Monthly cost estimate

Prices for `eu-central-1` in December 2026, before the free tier. The estimate assumes 100,000 MCP requests a month in Prod, little traffic in Stage, and three consuming clients that each fetch a token every hour.

| Item                                                       | USD per month |
| ---------------------------------------------------------- | ------------- |
| WAF: 2 web ACLs at 5 USD plus 4 rules at 1 USD each        | 18.00         |
| Cognito: about 2,200 token requests at 0.00225 USD         | 4.95          |
| KMS key                                                    | 1.00          |
| CloudWatch: 8 alarms, logs and X-Ray                       | 1.70          |
| API Gateway: 100,000 requests at 3.70 USD per million      | 0.37          |
| Lambda arm64: 100,000 requests, 1 GB, 0.2 seconds each     | 0.29          |
| ECR storage, CodePipeline and CodeBuild for a few releases | 0.50          |
| **Total**                                                  | **about 27**  |

WAF is two thirds of the total and does not grow with traffic. Each further million requests adds about 7.50 USD: 3.70 for API Gateway, 2.87 for Lambda and 0.60 for WAF, plus logs. The hosted zone `dodofarm.net` exists already, and the ACM certificates are free.

## Known limitations

- **Lambda concurrency.** The account limit of 10 caps Stage and Prod together at 10 requests in flight. Requests beyond the burst limits get `429`.
- **TLS 1.3 only.** The custom domain accepts only TLS 1.3. A client that supports only TLS 1.2 fails the handshake.
- **Request size.** The WAF common rule group blocks request bodies larger than 8 KB with `403`. The server limits SQL to 3,000 characters, so a `run_query` request stays below that.
- **Timeout.** A request that runs longer than 25 seconds fails. The REST API integration timeout is 29 seconds.
- **Shared account.** Stage and Prod share quotas and the CloudFormation execution role. See [Accounts](#accounts-one-account-stage-next-to-prod).
- **One region.** Everything runs in `eu-central-1`. Cognito, the API and the database image are not replicated.
- **No alert receivers.** Nobody gets an alarm until someone subscribes to the alert topics.
- **First push.** Until step 3 of the [first deployment](#first-deployment), this repository's workflows fail, because their GitHub roles do not exist. Until step 4, `cdk diff` fails, because the manifest holds no image.
