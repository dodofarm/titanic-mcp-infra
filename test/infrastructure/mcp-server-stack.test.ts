import * as cdk from 'aws-cdk-lib/core';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { McpServerStack } from '../../lib/infrastructure/mcp-server-stack.ts';
import { EnvironmentStage } from '../../lib/pipeline/environment-stage.ts';

const env = { account: '111111111111', region: 'eu-central-1' };

describe('McpServerStack', () => {
  let stack: McpServerStack;
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const topicStack = new cdk.Stack(app, 'Topic', { env });
    stack = new McpServerStack(app, 'McpServer', {
      env,
      environment: 'prod',
      image: {
        repository: '111111111111.dkr.ecr.eu-central-1.amazonaws.com/artifacts',
        imageTag: 'titanic-mcp.titanic-mcp.titanic-mcp.1.0.0',
        version: '1.0.0',
        commitSha: 'abc1234',
      },
      alertTopic: new sns.Topic(topicStack, 'Alerts'),
    });
    template = Template.fromStack(stack);
  });

  const methodOn = (pathPart: string) => {
    const resources = template.findResources('AWS::ApiGateway::Resource', {
      Properties: { PathPart: pathPart },
    });
    const [resourceId] = Object.keys(resources);
    const methods = template.findResources('AWS::ApiGateway::Method', {
      Properties: { ResourceId: { Ref: resourceId } },
    });
    return Object.values(methods)[0]!.Properties;
  };

  test('the MCP route requires a Cognito token with the read scope', () => {
    const method = methodOn('mcp');
    expect(method).toMatchObject({
      HttpMethod: 'ANY',
      AuthorizationType: 'COGNITO_USER_POOLS',
      AuthorizationScopes: ['titanic-mcp/read'],
    });
    expect(method.AuthorizerId).toBeDefined();
  });

  test('a 401 asks for a bearer token', () => {
    template.hasResourceProperties('AWS::ApiGateway::GatewayResponse', {
      ResponseType: 'UNAUTHORIZED',
      ResponseParameters: { 'gatewayresponse.header.WWW-Authenticate': "'Bearer'" },
    });
  });

  test('the function gets the environment variables from the interface contract', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Architectures: ['arm64'],
      Environment: { Variables: Match.exact({ LOG_LEVEL: 'INFO' }) },
    });
  });

  test('the web ACL is associated with the API stage', () => {
    const [webAclId] = Object.keys(template.findResources('AWS::WAFv2::WebACL'));
    const [stageId] = Object.keys(template.findResources('AWS::ApiGateway::Stage'));
    template.hasResourceProperties('AWS::WAFv2::WebACLAssociation', {
      WebACLArn: { 'Fn::GetAtt': [webAclId, 'Arn'] },
      ResourceArn: {
        'Fn::Join': ['', Match.arrayWith([{ Ref: stageId }])],
      },
    });
  });

  test('alarms on API errors and latency and on Lambda errors and throttles', () => {
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm')).map(
      (alarm) => alarm.Properties
    );
    expect(alarms.map((alarm) => alarm.MetricName).sort()).toEqual([
      '5XXError',
      'Errors',
      'Latency',
      'Throttles',
    ]);
    for (const alarm of alarms) {
      expect(alarm.AlarmActions).toHaveLength(1);
    }
  });
});

describe('EnvironmentStage', () => {
  test('skipMcpServer leaves out the MCP server stack with a warning', () => {
    const app = new cdk.App({ context: { skipMcpServer: 'true' } });
    const stage = new EnvironmentStage(app, 'Stage', { environment: 'stage', env });

    expect(stage.mcpServer).toBeUndefined();
    const alertTopic = stage.node.findChild('AlertTopic') as cdk.Stack;
    Annotations.fromStack(alertTopic).hasWarning(
      '*',
      Match.stringLikeRegexp('McpServer is skipped')
    );
  });
});
