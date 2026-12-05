import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { GitHubActionsStack } from './github-actions-stack.ts';
import type { ApplicationRepo } from '../config/constants.ts';

export interface ApplicationRepoGitHubActionsProps {
  /**
   * The application repository to create permissions for
   */
  readonly appRepo: ApplicationRepo;

  /**
   * The GitHub OIDC provider for authentication
   */
  readonly githubOidcProvider: iam.IOpenIdConnectProvider;

  /**
   * AWS account ID where CI/CD resources live (ECR, KMS)
   */
  readonly cicdAccountId: string;

  /**
   * AWS region for resource ARNs
   */
  readonly awsRegion: string;

  /**
   * The shared ECR repository for container images
   */
  readonly ecrRepository: ecr.IRepository;

  /**
   * ARN of the KMS key used to encrypt ECR images.
   */
  readonly deploymentResourcesKmsKeyArn: string;
}

/**
 * Creates a GitHubActionsStack for a single application repository that can push
 * images to the shared ECR repository.
 */
export function createApplicationRepoGitHubActions(
  scope: Construct,
  props: ApplicationRepoGitHubActionsProps
): GitHubActionsStack {
  const {
    appRepo,
    githubOidcProvider,
    cicdAccountId,
    awsRegion,
    ecrRepository,
    deploymentResourcesKmsKeyArn,
  } = props;

  // Construct a PascalCase stack id from the repo name
  // e.g. 'titanic-mcp' -> 'TitanicMcp'
  const stackId = appRepo.repo
    .split(/[-_]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

  return new GitHubActionsStack(scope, `${stackId}GitHubActions`, {
    githubOrg: appRepo.org,
    githubOrgId: appRepo.orgId,
    githubRepo: appRepo.repo,
    githubRepoId: appRepo.repoId,
    githubEnvironment: appRepo.environment,
    githubOidcProvider,
    additionalPolicies: [
      // ECR authentication (account-wide, no resource scoping possible)
      new iam.PolicyStatement({
        sid: 'AllowEcrAuth',
        effect: iam.Effect.ALLOW,
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'],
      }),
      // ECR push - scoped to the shared repository
      // (tag-level restriction is not supported by IAM)
      new iam.PolicyStatement({
        sid: 'AllowEcrPush',
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:GetDownloadUrlForLayer',
          'ecr:BatchGetImage',
          'ecr:PutImage',
          'ecr:InitiateLayerUpload',
          'ecr:UploadLayerPart',
          'ecr:CompleteLayerUpload',
          'ecr:DescribeImages',
        ],
        resources: [ecrRepository.repositoryArn],
      }),
      // KMS - encrypt / decrypt for the shared deployment resources key
      new iam.PolicyStatement({
        sid: 'AllowKmsForDeploymentResources',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: [deploymentResourcesKmsKeyArn],
      }),
    ],
    env: { account: cicdAccountId, region: awsRegion },
  });
}
