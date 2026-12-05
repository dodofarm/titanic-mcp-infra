import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';

export interface GitHubActionsStackProps extends cdk.StackProps {
  /**
   * GitHub organization or user name
   * @example 'dodofarm'
   */
  readonly githubOrg: string;

  /**
   * Numeric GitHub ID of the organization or user
   * @example 120017300
   */
  readonly githubOrgId: number;

  /**
   * GitHub repository name
   * @example 'titanic-mcp-infra'
   */
  readonly githubRepo: string;

  /**
   * Numeric GitHub ID of the repository
   * @example 1484774084
   */
  readonly githubRepoId: number;

  /**
   * GitHub environment name.
   * @example 'prod', 'dev', 'stage'
   */
  readonly githubEnvironment: string;

  /**
   * AWS account IDs and names to give permissions to lookup (read-only access)
   * @example [['123456789012', 'Dev'], ['987654321098', 'Prod']]
   * @default - No lookup permissions
   */
  readonly lookupAccountIds?: [string, string][];

  /**
   * The GitHub OIDC provider to use for authentication.
   * This should be created once in the CI/CD account using GitHubOIDCProviderStack.
   */
  readonly githubOidcProvider: iam.IOpenIdConnectProvider;

  /**
   * Additional IAM policy statements to attach to the GitHub Actions role.
   * Use this to grant custom permissions like ECR push access.
   * @example [
   *   new iam.PolicyStatement({
   *     effect: iam.Effect.ALLOW,
   *     actions: ['ecr:PutImage', 'ecr:InitiateLayerUpload', ...],
   *     resources: ['arn:aws:ecr:*:*:repository/my-repo'],
   *   })
   * ]
   * @default - No additional permissions
   */
  readonly additionalPolicies?: iam.PolicyStatement[];
}

/**
 * CDK Stack that sets up GitHub Actions OIDC authentication for AWS.
 *
 * Creates an IAM role that GitHub Actions workflows from one repository and environment
 * can assume through the shared GitHub OIDC provider.
 */
export class GitHubActionsStack extends cdk.Stack {
  public readonly role: iam.IRole;

  constructor(scope: Construct, id: string, props: GitHubActionsStackProps) {
    super(scope, id, props);

    const lookupAccountIds = props.lookupAccountIds ?? [];
    const additionalPolicies = props.additionalPolicies ?? [];

    if (lookupAccountIds.length === 0 && additionalPolicies.length === 0) {
      throw new Error('Provide lookupAccountIds or additionalPolicies');
    }
    // Build the subject identifier for GitHub OIDC
    const subjectIdentifier = `repo:${props.githubOrg}@${props.githubOrgId}/${props.githubRepo}@${props.githubRepoId}:environment:${props.githubEnvironment}`;

    // If no environment is specified, use StringLike for sub condition to match whole repo
    const conditions = {
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': subjectIdentifier,
      },
    };

    // Create the IAM role for GitHub Actions
    const githubActionsRole = new iam.Role(this, 'GitHubActionsRole', {
      roleName: `${props.githubRepo}-${props.githubEnvironment}-github-actions-role`,
      description: `Role for GitHub Actions ${props.githubRepo}-${props.githubEnvironment} workflows to assume for deployments`,
      assumedBy: new iam.OpenIdConnectPrincipal(props.githubOidcProvider, conditions),
    });

    // Create policy statements
    const policyStatements: iam.PolicyStatement[] = [];

    // Grant permissions to assume CDK lookup roles in lookup accounts
    lookupAccountIds.forEach((accountId) =>
      policyStatements.push(
        new iam.PolicyStatement({
          sid: `AllowAssumeLookupRoleIn${accountId[1]}Account`,
          effect: iam.Effect.ALLOW,
          actions: ['sts:AssumeRole'],
          resources: [`arn:aws:iam::${accountId[0]}:role/cdk-*-lookup-role-*`],
        })
      )
    );

    // Add additional custom policy statements
    policyStatements.push(...additionalPolicies);

    const rolePolicy = new iam.Policy(this, 'GitHubActionsRolePolicy', {
      statements: policyStatements,
    });
    rolePolicy.attachToRole(githubActionsRole);

    this.role = githubActionsRole;

    // Suppress CDK Nag warnings for wildcard permissions in CDK lookup role ARNs and
    // additional policies (ecr:GetAuthorizationToken has no resource scope)
    NagSuppressions.addResourceSuppressions(
      rolePolicy,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'CDK lookup role names contain the bootstrap qualifier, and ecr:GetAuthorizationToken does not support resource scoping.',
        },
      ],
      true
    );

    // Output the role ARN for use in GitHub Actions
    new cdk.CfnOutput(this, 'RoleArn', {
      value: githubActionsRole.roleArn,
      description: 'ARN of the IAM role for GitHub Actions',
      exportName: `${id}-RoleArn`,
    });

    // output the accounts to lookup
    if (lookupAccountIds.length > 0) {
      new cdk.CfnOutput(this, 'GitHubActionsLookupAccountIds', {
        value: lookupAccountIds.map(([id, name]) => `${name}:${id}`).join(', '),
        description: 'AWS account IDs with permissions to lookup',
        exportName: `${id}-LookupAccountIds`,
      });
    }
  }
}
