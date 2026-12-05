import * as cdk from 'aws-cdk-lib/core';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import {
  type Environment,
  apiThrottling,
  hostedZone,
  mcpClientNames,
  mcpHostnames,
  smokeTestClientName,
} from '../config/constants.ts';
import { type ContainerArtifact, getLambdaDockerImageCode } from '../config/version-manifest.ts';

/** Cognito resource server identifier and the only scope it defines. */
const RESOURCE_SERVER_ID = 'titanic-mcp';
const READ_SCOPE = 'read';
/** Scope that API Gateway requires on every MCP request. */
export const REQUIRED_SCOPE = `${RESOURCE_SERVER_ID}/${READ_SCOPE}`;

/**
 * Tag on the user pool that names its environment. The pipeline smoke test may read
 * client secrets only from the pool whose tag matches its own environment.
 */
export const ENVIRONMENT_TAG = 'titanic-mcp:environment';

/** Requests per IP in a five-minute window before WAF blocks that IP. */
const WAF_RATE_LIMIT_PER_IP = 600;

export interface McpServerStackProps extends cdk.StackProps {
  /**
   * Environment name, used in every physical name
   */
  readonly environment: Environment;
  /**
   * Container image from the version manifest
   */
  readonly image: ContainerArtifact;
  /**
   * SNS topic that the alarms publish to
   */
  readonly alertTopic: sns.ITopic;
}

/**
 * CDK Stack that runs the Titanic MCP server: a Lambda container behind a regional
 * API Gateway REST API with a custom domain, WAF, a Cognito authorizer and alarms.
 */
export class McpServerStack extends cdk.Stack {
  /** Public MCP endpoint URL. */
  public readonly mcpUrl: cdk.CfnOutput;
  /** Cognito token endpoint for the client-credentials grant. */
  public readonly tokenUrl: cdk.CfnOutput;
  /** Cognito user pool ID. */
  public readonly userPoolId: cdk.CfnOutput;
  /** App client ID that the pipeline smoke test uses. */
  public readonly smokeTestClientId: cdk.CfnOutput;

  constructor(scope: Construct, id: string, props: McpServerStackProps) {
    super(scope, id, props);

    const { environment } = props;
    const name = `titanic-mcp-${environment}`;
    const hostname = mcpHostnames[environment];
    const mcpUrl = `https://${hostname}/mcp`;
    const removalPolicy =
      environment === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
    const logRetention = logs.RetentionDays.THREE_MONTHS;

    // Cognito: OAuth 2.0 authorization server for machine clients
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: name,
      selfSignUpEnabled: false,
      removalPolicy,
    });
    cdk.Tags.of(userPool).add(ENVIRONMENT_TAG, environment);

    const readScope = new cognito.ResourceServerScope({
      scopeName: READ_SCOPE,
      scopeDescription: 'Query the Titanic dataset',
    });
    const resourceServer = userPool.addResourceServer('ResourceServer', {
      identifier: RESOURCE_SERVER_ID,
      scopes: [readScope],
    });

    // Domain prefixes are global per region, so the account ID keeps them unique
    const domain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `${name}-${this.account}` },
    });

    // One app client per consuming team, each with its own secret
    const clients = mcpClientNames.map((clientName) =>
      userPool.addClient(`Client-${clientName}`, {
        userPoolClientName: clientName,
        generateSecret: true,
        // Turn off the user sign-in flows that Cognito enables by default
        authFlows: { userSrp: false, custom: false },
        oAuth: {
          flows: { clientCredentials: true },
          scopes: [cognito.OAuthScope.resourceServer(resourceServer, readScope)],
        },
        accessTokenValidity: cdk.Duration.minutes(60),
      })
    );
    const smokeTestClient = clients[mcpClientNames.indexOf(smokeTestClientName)];
    if (!smokeTestClient) {
      throw new Error(`mcpClientNames must include '${smokeTestClientName}'`);
    }

    // Lambda: the MCP server container, run through Lambda Web Adapter
    const fn = new lambda.DockerImageFunction(this, 'Function', {
      functionName: name,
      description: `Titanic MCP server (${environment})`,
      code: getLambdaDockerImageCode(this, 'ImageRepository', props.image),
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      // Ends before the 29-second API Gateway integration timeout, so Lambda logs the timeout
      timeout: cdk.Duration.seconds(25),
      environment: { LOG_LEVEL: 'INFO' },
      logGroup: new logs.LogGroup(this, 'FunctionLogs', {
        logGroupName: `/aws/lambda/${name}`,
        retention: logRetention,
        removalPolicy,
      }),
      tracing: lambda.Tracing.ACTIVE,
    });

    // API Gateway REST API on a custom domain
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', hostedZone);
    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: hostname,
      validation: acm.CertificateValidation.fromDns(zone),
    });

    const accessLogs = new logs.LogGroup(this, 'AccessLogs', {
      logGroupName: `/aws/apigateway/${name}`,
      retention: logRetention,
      removalPolicy,
    });

    const throttling = apiThrottling[environment];
    const api = new apigateway.RestApi(this, 'Api', {
      restApiName: name,
      description: `Titanic MCP server (${environment})`,
      endpointConfiguration: { types: [apigateway.EndpointType.REGIONAL] },
      domainName: {
        domainName: hostname,
        certificate,
        endpointType: apigateway.EndpointType.REGIONAL,
        // TLS 1.3 only. STRICT rejects requests whose SNI does not match this domain.
        securityPolicy: apigateway.SecurityPolicy.TLS13_1_3_2025_09,
        endpointAccessMode: apigateway.EndpointAccessMode.STRICT,
      },
      deployOptions: {
        stageName: environment,
        tracingEnabled: true,
        throttlingRateLimit: throttling.rateLimit,
        throttlingBurstLimit: throttling.burstLimit,
        accessLogDestination: new apigateway.LogGroupLogDestination(accessLogs),
        // requestId matches the request_id in the server's tool call logs
        accessLogFormat: apigateway.AccessLogFormat.custom(
          JSON.stringify({
            requestId: apigateway.AccessLogField.contextRequestId(),
            ip: apigateway.AccessLogField.contextIdentitySourceIp(),
            requestTime: apigateway.AccessLogField.contextRequestTime(),
            httpMethod: apigateway.AccessLogField.contextHttpMethod(),
            path: apigateway.AccessLogField.contextPath(),
            status: apigateway.AccessLogField.contextStatus(),
            responseLength: apigateway.AccessLogField.contextResponseLength(),
            integrationLatency: apigateway.AccessLogField.contextIntegrationLatency(),
            clientId: apigateway.AccessLogField.contextAuthorizerClaims('client_id'),
            error: apigateway.AccessLogField.contextErrorMessage(),
          })
        ),
      },
    });

    new route53.ARecord(this, 'AliasRecord', {
      zone,
      recordName: hostname,
      target: route53.RecordTarget.fromAlias(new route53Targets.ApiGateway(api)),
    });

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'Authorizer', {
      authorizerName: name,
      cognitoUserPools: [userPool],
    });
    // Adds a resource policy statement per method, so only this API can invoke the function
    const integration = new apigateway.LambdaIntegration(fn);

    // ANY, so that GET and DELETE reach the server, which answers 405 in stateless mode
    api.root.addResource('mcp').addMethod('ANY', integration, {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
      authorizationScopes: [REQUIRED_SCOPE],
    });

    // Tells clients that the API expects a bearer token (RFC 6750)
    api.addGatewayResponse('Unauthorized', {
      type: apigateway.ResponseType.UNAUTHORIZED,
      statusCode: '401',
      responseHeaders: { 'WWW-Authenticate': "'Bearer'" },
    });

    // WAF on the API stage
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: true,
    });
    const managedRuleGroup = (ruleGroup: string, priority: number) => ({
      name: ruleGroup,
      priority,
      overrideAction: { none: {} },
      statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: ruleGroup } },
      visibilityConfig: visibility(ruleGroup),
    });
    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: visibility(name),
      rules: [
        managedRuleGroup('AWSManagedRulesAmazonIpReputationList', 0),
        {
          name: 'RateLimitPerIp',
          priority: 1,
          action: { block: {} },
          statement: {
            rateBasedStatement: { limit: WAF_RATE_LIMIT_PER_IP, aggregateKeyType: 'IP' },
          },
          visibilityConfig: visibility('RateLimitPerIp'),
        },
        managedRuleGroup('AWSManagedRulesKnownBadInputsRuleSet', 2),
        // No SQL injection rule set: the run_query tool accepts SQL by design
        managedRuleGroup('AWSManagedRulesCommonRuleSet', 3),
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'WebAclAssociation', {
      resourceArn: api.deploymentStage.stageArn,
      webAclArn: webAcl.attrArn,
    });

    // Alarms
    const period = cdk.Duration.minutes(5);
    // No traffic is not an outage, so missing data counts as OK
    const treatMissingData = cloudwatch.TreatMissingData.NOT_BREACHING;
    const alarms = [
      new cloudwatch.Alarm(this, 'Api5xxRateAlarm', {
        alarmName: `${name}-api-5xx-rate`,
        alarmDescription: 'More than 5% of API requests returned a 5XX error.',
        metric: api.deploymentStage.metricServerError({ statistic: 'Average', period }),
        threshold: 0.05,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        treatMissingData,
      }),
      new cloudwatch.Alarm(this, 'ApiLatencyP99Alarm', {
        alarmName: `${name}-api-latency-p99`,
        alarmDescription: 'API p99 latency is above 10 seconds.',
        metric: api.deploymentStage.metricLatency({ statistic: 'p99', period }),
        threshold: 10_000,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        treatMissingData,
      }),
      new cloudwatch.Alarm(this, 'FunctionErrorsAlarm', {
        alarmName: `${name}-function-errors`,
        alarmDescription: 'The Lambda function failed or timed out.',
        metric: fn.metricErrors({ period }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData,
      }),
      new cloudwatch.Alarm(this, 'FunctionThrottlesAlarm', {
        alarmName: `${name}-function-throttles`,
        alarmDescription: 'Lambda throttled requests. Check the account concurrency limit.',
        metric: fn.metricThrottles({ period }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData,
      }),
    ];
    for (const alarm of alarms) {
      alarm.addAlarmAction(new cloudwatchActions.SnsAction(props.alertTopic));
    }

    // ---------------------------------------------------------------
    // Outputs
    // ---------------------------------------------------------------
    this.mcpUrl = new cdk.CfnOutput(this, 'McpUrl', {
      value: mcpUrl,
      description: 'MCP endpoint',
    });
    this.tokenUrl = new cdk.CfnOutput(this, 'TokenUrl', {
      value: `${domain.baseUrl()}/oauth2/token`,
      description: 'Cognito token endpoint for the client-credentials grant',
    });
    this.userPoolId = new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      description: 'Cognito user pool ID',
    });
    this.smokeTestClientId = new cdk.CfnOutput(this, 'SmokeTestClientId', {
      value: smokeTestClient.userPoolClientId,
      description: 'App client ID of the pipeline smoke test',
    });

    this.addNagSuppressions(userPool, fn, api);
  }

  private addNagSuppressions(
    userPool: cognito.UserPool,
    fn: lambda.Function,
    api: apigateway.RestApi
  ): void {
    NagSuppressions.addResourceSuppressions(userPool, [
      {
        id: 'AwsSolutions-COG1',
        reason: 'The pool has no users. Machine clients authenticate with client secrets.',
      },
      {
        id: 'AwsSolutions-COG2',
        reason: 'The pool has no users. MFA does not apply to the client-credentials grant.',
      },
      {
        id: 'AwsSolutions-COG3',
        reason: 'The pool has no users. Threat protection does not cover client credentials.',
      },
      {
        id: 'AwsSolutions-COG8',
        reason: 'The pool has no users. Plus plan features protect user sign-ins only.',
      },
    ]);
    NagSuppressions.addResourceSuppressions(
      fn,
      [
        {
          id: 'AwsSolutions-IAM4',
          reason: 'The basic execution policy only lets the function write its logs.',
          appliesTo: [
            'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
          ],
        },
        {
          id: 'AwsSolutions-IAM5',
          reason: 'X-Ray trace upload actions do not support resource-level permissions.',
          appliesTo: ['Resource::*'],
        },
      ],
      true
    );
    NagSuppressions.addResourceSuppressions(
      api,
      [
        {
          id: 'AwsSolutions-APIG2',
          reason:
            'The MCP server validates each JSON-RPC request. A gateway model would duplicate it.',
        },
        {
          id: 'AwsSolutions-APIG6',
          reason:
            'Execution logs need an account-wide API Gateway role. The access log covers each request.',
        },
      ],
      true
    );
  }
}
