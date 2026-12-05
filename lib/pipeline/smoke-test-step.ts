import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as pipelines from 'aws-cdk-lib/pipelines';
import type { EnvironmentStage } from './environment-stage.ts';
import { ENVIRONMENT_TAG, REQUIRED_SCOPE } from '../infrastructure/mcp-server-stack.ts';

/**
 * Calls the deployed MCP server with the smoke-test client: gets a token with the
 * client-credentials grant, calls the describe_schema tool and fails on any error.
 * Returns no step when the stage was synthesized without the MCP server.
 */
export function smokeTest(stage: EnvironmentStage): pipelines.Step[] {
  const server = stage.mcpServer;
  if (!server) return [];

  const { account, region } = cdk.Stack.of(server);
  return [
    new pipelines.CodeBuildStep('SmokeTest', {
      envFromCfnOutputs: {
        MCP_URL: server.mcpUrl,
        TOKEN_URL: server.tokenUrl,
        USER_POOL_ID: server.userPoolId,
        CLIENT_ID: server.smokeTestClientId,
      },
      rolePolicyStatements: [
        // The pool ID is unknown at synth time, so the tag pins the grant to this stage's pool
        new iam.PolicyStatement({
          actions: ['cognito-idp:DescribeUserPoolClient'],
          resources: [`arn:aws:cognito-idp:${region}:${account}:userpool/*`],
          conditions: {
            StringEquals: { [`aws:ResourceTag/${ENVIRONMENT_TAG}`]: stage.environment },
          },
        }),
      ],
      // The CodeBuild Lambda image has no jq, so Node.js parses the JSON. The retries cover a
      // custom domain that is not reachable yet right after its first deployment.
      commands: [
        'CLIENT_SECRET=$(aws cognito-idp describe-user-pool-client --user-pool-id "$USER_POOL_ID" --client-id "$CLIENT_ID" --query UserPoolClient.ClientSecret --output text)',
        `curl -sS --fail-with-body --retry 5 --retry-all-errors --retry-delay 10 -o token.json -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials -d scope=${REQUIRED_SCOPE} "$TOKEN_URL" || (cat token.json; exit 1)`,
        `TOKEN=$(node -e 'const t = JSON.parse(require("fs").readFileSync("token.json", "utf8")).access_token; if (!t) process.exit(1); console.log(t)')`,
        [
          'STATUS=$(curl -sS --retry 5 --retry-all-errors --retry-delay 10 -o response.json -w "%{http_code}" -X POST "$MCP_URL"',
          '-H "Authorization: Bearer $TOKEN"',
          '-H "Content-Type: application/json"',
          '-H "Accept: application/json, text/event-stream"',
          '-H "MCP-Protocol-Version: 2026-07-28"',
          '-H "Mcp-Method: tools/call"',
          '-H "Mcp-Name: describe_schema"',
          `-d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"describe_schema","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}')`,
        ].join(' '),
        'echo "HTTP $STATUS" && head -c 2000 response.json && echo',
        'test "$STATUS" = 200',
        `node -e 'const r = JSON.parse(require("fs").readFileSync("response.json", "utf8")); process.exit(r.result && r.result.isError !== true ? 0 : 1)'`,
      ],
    }),
  ];
}
