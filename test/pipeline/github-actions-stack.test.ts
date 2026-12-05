import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IOpenIdConnectProvider } from 'aws-cdk-lib/aws-iam';
import { Template } from 'aws-cdk-lib/assertions';
import { GitHubActionsStack } from '../../lib/pipeline/github-actions-stack.ts';
import { GitHubOIDCProviderStack } from '../../lib/pipeline/github-oidc-provider-stack.ts';

describe('GitHubActionsStack', () => {
  let app: cdk.App;
  let oidcProvider: IOpenIdConnectProvider;
  let template: Template;

  beforeEach(() => {
    app = new cdk.App();
    const oidcStack = new GitHubOIDCProviderStack(app, 'TestOIDCProvider');
    oidcProvider = oidcStack.provider;

    const stack = new GitHubActionsStack(app, 'TestGitHubActions', {
      githubOrg: 'example-org',
      githubOrgId: 11,
      githubRepo: 'example-infra',
      githubRepoId: 22,
      githubEnvironment: 'prod',
      githubOidcProvider: oidcProvider,
      lookupAccountIds: [['333333333333', 'Cicd']],
    });
    template = Template.fromStack(stack);
  });

  test('creates IAM role with correct name', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'example-infra-prod-github-actions-role',
    });
  });

  test('IAM role has correct trust policy for GitHub environment', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:example-org@11/example-infra@22:environment:prod',
              },
            },
            Effect: 'Allow',
          },
        ],
      },
    });
  });

  test('IAM role has permissions to assume CDK lookup roles', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Resource: 'arn:aws:iam::333333333333:role/cdk-*-lookup-role-*',
            Sid: 'AllowAssumeLookupRoleInCicdAccount',
          },
        ],
      },
    });
  });

  test('creates CloudFormation outputs', () => {
    template.hasOutput('RoleArn', {
      Description: 'ARN of the IAM role for GitHub Actions',
      Export: {
        Name: 'TestGitHubActions-RoleArn',
      },
    });

    template.hasOutput('GitHubActionsLookupAccountIds', {
      Description: 'AWS account IDs with permissions to lookup',
      Export: {
        Name: 'TestGitHubActions-LookupAccountIds',
      },
    });
  });

  test('throws when neither lookup accounts nor policies are provided', () => {
    expect(
      () =>
        new GitHubActionsStack(app, 'Invalid', {
          githubOrg: 'example-org',
          githubOrgId: 11,
          githubRepo: 'example-infra',
          githubRepoId: 22,
          githubEnvironment: 'prod',
          githubOidcProvider: oidcProvider,
        })
    ).toThrow('Provide lookupAccountIds or additionalPolicies');
  });

  describe('when additionalPolicies are provided', () => {
    let policyTemplate: Template;

    beforeEach(() => {
      const policyApp = new cdk.App();
      const oidcStack = new GitHubOIDCProviderStack(policyApp, 'TestOIDCProviderPolicy');
      const policyOidcProvider = oidcStack.provider;

      const stack = new GitHubActionsStack(policyApp, 'TestGitHubActionsPolicy', {
        githubOrg: 'other-org',
        githubOrgId: 33,
        githubRepo: 'other-repo',
        githubRepoId: 44,
        githubEnvironment: 'prod',
        githubOidcProvider: policyOidcProvider,
        additionalPolicies: [
          new iam.PolicyStatement({
            sid: 'AllowEcrAuth',
            effect: iam.Effect.ALLOW,
            actions: ['ecr:GetAuthorizationToken'],
            resources: ['*'],
          }),
          new iam.PolicyStatement({
            sid: 'AllowEcrPush',
            effect: iam.Effect.ALLOW,
            actions: [
              'ecr:BatchCheckLayerAvailability',
              'ecr:PutImage',
              'ecr:InitiateLayerUpload',
              'ecr:UploadLayerPart',
              'ecr:CompleteLayerUpload',
              'ecr:GetDownloadUrlForLayer',
            ],
            resources: ['arn:aws:ecr:us-east-1:123456789012:repository/my-repo'],
          }),
        ],
      });
      policyTemplate = Template.fromStack(stack);
    });

    test('creates IAM role with correct name', () => {
      policyTemplate.hasResourceProperties('AWS::IAM::Role', {
        RoleName: 'other-repo-prod-github-actions-role',
      });
    });

    test('IAM role has additional policy statements', () => {
      policyTemplate.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: [
            {
              Action: 'ecr:GetAuthorizationToken',
              Effect: 'Allow',
              Resource: '*',
              Sid: 'AllowEcrAuth',
            },
            {
              Action: [
                'ecr:BatchCheckLayerAvailability',
                'ecr:PutImage',
                'ecr:InitiateLayerUpload',
                'ecr:UploadLayerPart',
                'ecr:CompleteLayerUpload',
                'ecr:GetDownloadUrlForLayer',
              ],
              Effect: 'Allow',
              Resource: 'arn:aws:ecr:us-east-1:123456789012:repository/my-repo',
              Sid: 'AllowEcrPush',
            },
          ],
        },
      });
    });
  });
});
