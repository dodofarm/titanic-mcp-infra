import * as cdk from 'aws-cdk-lib/core';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { GitHubOIDCProviderStack } from '../../lib/pipeline/github-oidc-provider-stack.ts';
import { createApplicationRepoGitHubActions } from '../../lib/pipeline/application-repo-github-actions-stack.ts';

const TEST_KMS_KEY_ARN = 'arn:aws:kms:us-east-1:111111111111:key/test-key-id';

describe('createApplicationRepoGitHubActions', () => {
  let app: cdk.App;
  let template: Template;

  const testEnv = { account: '111111111111', region: 'us-east-1' };

  beforeEach(() => {
    app = new cdk.App();
    const oidcStack = new GitHubOIDCProviderStack(app, 'OIDCProvider', { env: testEnv });
    const sharedStack = new cdk.Stack(app, 'Shared', { env: testEnv });
    const repository = new ecr.Repository(sharedStack, 'TestRepo', {
      repositoryName: 'artifacts',
    });

    const stack = createApplicationRepoGitHubActions(app, {
      appRepo: {
        org: 'example-org',
        orgId: 11,
        repo: 'example-app',
        repoId: 33,
        environment: 'prod',
      },
      githubOidcProvider: oidcStack.provider,
      cicdAccountId: '111111111111',
      awsRegion: 'us-east-1',
      ecrRepository: repository,
      deploymentResourcesKmsKeyArn: TEST_KMS_KEY_ARN,
    });

    template = Template.fromStack(stack);
  });

  test('creates IAM role with correct name derived from repo', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'example-app-prod-github-actions-role',
    });
  });

  test('trust policy uses correct GitHub OIDC subject', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:example-org@11/example-app@33:environment:prod',
              },
            },
            Effect: 'Allow',
          },
        ],
      },
    });
  });

  test('grants ECR auth and push permissions', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ecr:GetAuthorizationToken',
            Effect: 'Allow',
            Resource: '*',
            Sid: 'AllowEcrAuth',
          }),
          Match.objectLike({
            Action: Match.arrayWith(['ecr:PutImage', 'ecr:InitiateLayerUpload']),
            Effect: 'Allow',
            Sid: 'AllowEcrPush',
          }),
        ]),
      },
    });
  });

  test('grants KMS permissions for the deployment resources key', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowKmsForDeploymentResources',
            Effect: 'Allow',
            Action: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey*'],
          }),
        ]),
      },
    });
  });

  test('stack id is PascalCase of repo name', () => {
    // The stack should have been created with id 'MyAppGitHubActions'
    const testApp = new cdk.App();
    const env = { account: '222222222222', region: 'us-east-1' };
    const shared = new cdk.Stack(testApp, 'Shared', { env });
    const stack = createApplicationRepoGitHubActions(testApp, {
      appRepo: {
        org: 'example-org',
        orgId: 11,
        repo: 'my-app',
        repoId: 55,
        environment: 'prod',
      },
      githubOidcProvider: new GitHubOIDCProviderStack(testApp, 'OIDC2', { env }).provider,
      cicdAccountId: '222222222222',
      awsRegion: 'us-east-1',
      ecrRepository: new ecr.Repository(shared, 'Repo', { repositoryName: 'artifacts' }),
      deploymentResourcesKmsKeyArn: TEST_KMS_KEY_ARN,
    });

    expect(stack.stackName).toContain('MyAppGitHubActions');
  });
});
