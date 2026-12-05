# titanic-mcp-infra

AWS CDK infrastructure for the [Titanic MCP server](https://github.com/dodofarm/titanic-mcp). The server lets AI agents from other teams query the Titanic dataset over the Model Context Protocol (MCP). This repository deploys it to AWS with OAuth 2.0, WAF, APIGW etc. and runs the pipelines that release it.

The pipeline design is adapted from my open-source repositories [bergschacht-public](https://github.com/feuerstein-org/bergschacht-public) (this CDK layout) and [seilbahn](https://github.com/feuerstein-org/seilbahn) (GitHub Actions workflows that the app repository calls).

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

`version-manifests/latest.json` lists the image that deploys, so a git commit of this repository sets the whole deployed set in stone. Both pipelines read this repository through the CodeConnections connection in `lib/config/constants.ts`.

The smoke test runs in CodeBuild after each environment deploys. It reads the `smoke-test` client secret, gets a token, and calls the `describe_schema` tool.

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
| `mise run deploy -- <stacks>`       | Deploy with `AWS_REGION=eu-central-1`                                  |
| `mise run pin` and `mise run unpin` | Pin an image version, see [Pin and roll back](#pin-and-roll-back)      |

Synth reads the image from `version-manifests/latest.json` and the KMS key ID from `cdk.context.json`. With both committed, synth needs no AWS credentials. Every synth runs the cdk-nag `AwsSolutions` checks, and an unsuppressed error fails it.

## First-time setup

### Prerequisites

1. CDK is bootstrapped in `021869131512`, `eu-central-1`.
2. A CodeConnections connection to GitHub exists, and its ARN is `githubConnectionArn` in `lib/config/constants.ts`. The AWS Connector GitHub app can read this repository.
3. Both repositories have the GitHub environments `dev` and `prod`.
4. A GitHub App with **Contents: read and write** is installed on `titanic-mcp-infra`. The app repo uses it to commit manifest updates. If you protect `master`, let the app push to it.
5. `titanic-mcp` has the variables from its [GitHub settings](https://github.com/dodofarm/titanic-mcp#github-settings), and this repository has these variables and no secrets:

   | Variable                  | Value                              |
   | ------------------------- | ---------------------------------- |
   | `CICD_ACCOUNT_ID`         | `021869131512`                     |
   | `AWS_REGION`              | `eu-central-1`                     |
   | `INFRA_CDK_PIPELINE_NAME` | `TitanicMcpInfrastructurePipeline` |
   | `PROD_CDK_PIPELINE_NAME`  | `TitanicMcpProductionPipeline`     |

### First deployment

The MCP server stack needs an image from the version manifest, and the image needs the ECR repository and roles that the infrastructure pipeline creates. The context flag `skipMcpServer=true` breaks that loop. It leaves the MCP server stack out of the synth. Use the flag locally only before the first image exists.

1. Push this repository to `dodofarm/titanic-mcp-infra`. The workflow runs of this push fail, because the GitHub roles do not exist yet.
2. From your machine, deploy the KMS key, record its ID in `cdk.context.json`, and deploy the infrastructure pipeline. The pipelines cannot do lookups, so they need the committed file. If CDK asks for a newer bootstrap version, run `cdk bootstrap` first.

   ```bash
   mise run deploy -- SharedKmsKey -c skipMcpServer=true
   AWS_PROFILE=pers AWS_REGION=eu-central-1 mise run synth -- InfrastructurePipeline -c skipMcpServer=true
   git add cdk.context.json && git commit -m "Record the KMS key lookup" && git push
   mise run deploy -- InfrastructurePipeline -c skipMcpServer=true
   ```

3. The infrastructure pipeline starts on creation. It creates the ECR repository, the GitHub OIDC provider and the GitHub roles. Wait until `TitanicMcpInfrastructurePipeline` succeeds.
4. Push the app repository. seilbahn publishes the image and commits it to `version-manifests/latest.json` here. The deploy workflow run for that commit fails at **Trigger Production Pipeline**, because the pipeline does not exist yet.
5. Pull, then deploy the production pipeline from your machine:

   ```bash
   git pull && mise run deploy -- ProductionPipeline
   ```

6. The production pipeline deploys `Stage`, runs the smoke test and waits at **PromoteToProd**. Approve it in the CodePipeline console.

From then on, pushes to either repository release through the pipelines.

## Operate the service

### Add a consuming team

1. Add the team's client name to `mcpClientNames` in `lib/config/constants.ts`, for example `analytics-team`.
2. Commit and push. The production pipeline creates the client in Stage, then in Prod after approval.
3. Look up the user pool ID and token URL in the stack outputs, then the client ID and secret:

   ```bash
   aws cloudformation describe-stacks --stack-name Prod-McpServer --query "Stacks[0].Outputs" --output table
   aws cognito-idp list-user-pool-clients --user-pool-id <user-pool-id> --query "UserPoolClients[?ClientName=='analytics-team'].ClientId" --output text
   aws cognito-idp describe-user-pool-client --user-pool-id <user-pool-id> --client-id <client-id> --query UserPoolClient.ClientSecret --output text
   ```

4. Send the team the client ID, the secret, the token URL, the MCP URL and the scope `titanic-mcp/read` through a channel that is safe for secrets.

To remove a team, delete its name from `mcpClientNames` and push. CloudFormation deletes the client, and its tokens stop working when they expire.
