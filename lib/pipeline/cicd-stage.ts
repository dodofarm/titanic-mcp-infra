import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Construct } from 'constructs';
import { EcrStack } from '../infrastructure/ecr-stack.ts';
import { AlertTopicStack } from '../infrastructure/alert-topic-stack.ts';
import { GitHubOIDCProviderStack } from './github-oidc-provider-stack.ts';
import { GitHubActionsStack } from './github-actions-stack.ts';
import { createApplicationRepoGitHubActions } from './application-repo-github-actions-stack.ts';
import {
  type ApplicationRepo,
  ecrRepositoryName,
  infrastructurePipelineName,
  productionPipelineName,
} from '../config/constants.ts';

export interface CicdStageProps extends cdk.StageProps {
  /** Owner of the repository whose Actions control deployments. */
  readonly githubOwner: string;
  /** Numeric GitHub ID of the owner. */
  readonly githubOwnerId: number;
  /** Repository whose Actions control deployments. */
  readonly githubRepo: string;
  /** Numeric GitHub ID of the repository. */
  readonly githubRepoId: number;
  /**
   * The AWS account ID
   */
  readonly accountId: string;
  /**
   * AWS region for deployment
   */
  readonly awsRegion: string;
  /**
   * Application repositories that get scoped artifact-push permissions.
   * @default []
   */
  readonly applicationRepos?: ApplicationRepo[];
  /**
   * Shared KMS key ARN for encrypting deployment resources (ECR).
   */
  readonly encryptionKeyArn: string;
}

/**
 * Stage containing all infrastructure stacks for CI/CD: the ECR repository,
 * GitHub OIDC and roles, and the CI/CD alert topic.
 */
export class CicdStage extends cdk.Stage {
  constructor(scope: Construct, id: string, props: CicdStageProps) {
    super(scope, id, props);

    // Add CDK Nag checks to all stacks in this stage
    cdk.Aspects.of(this).add(new AwsSolutionsChecks({ verbose: true }));

    const { accountId, awsRegion, encryptionKeyArn } = props;
    const appRepos = props.applicationRepos ?? [];
    const env = { account: accountId, region: awsRegion };

    // GitHub OIDC Provider Stack - creates the OIDC provider once per account
    const githubOidcProviderStack = new GitHubOIDCProviderStack(this, 'GitHubOIDCProvider', {
      env,
    });

    // Role for this repo's checks and change detection to run CDK synth and diff
    new GitHubActionsStack(this, 'TitanicMcpInfraDevGitHubActions', {
      githubOrg: props.githubOwner,
      githubOrgId: props.githubOwnerId,
      githubRepo: props.githubRepo,
      githubRepoId: props.githubRepoId,
      githubEnvironment: 'dev',
      lookupAccountIds: [[accountId, 'Cicd']],
      githubOidcProvider: githubOidcProviderStack.provider,
      env,
    });

    // Role for this repo's deploy workflow to trigger the pipelines
    new GitHubActionsStack(this, 'TitanicMcpInfraProdGitHubActions', {
      githubOrg: props.githubOwner,
      githubOrgId: props.githubOwnerId,
      githubRepo: props.githubRepo,
      githubRepoId: props.githubRepoId,
      githubEnvironment: 'prod',
      githubOidcProvider: githubOidcProviderStack.provider,
      additionalPolicies: [
        new iam.PolicyStatement({
          sid: 'AllowTriggerPipelines',
          effect: iam.Effect.ALLOW,
          actions: ['codepipeline:StartPipelineExecution'],
          resources: [infrastructurePipelineName, productionPipelineName].map(
            (name) => `arn:aws:codepipeline:${awsRegion}:${accountId}:${name}`
          ),
        }),
      ],
      env,
    });

    // Alert topic for CI/CD findings (ECR image scans)
    const alertTopicStack = new AlertTopicStack(this, 'AlertTopic', {
      topicName: 'titanic-mcp-alerts-cicd',
      env,
    });

    // Shared ECR repository for all application images
    const ecrStack = new EcrStack(this, 'Ecr', {
      repositoryName: ecrRepositoryName,
      notificationTopic: alertTopicStack.topic,
      encryptionKeyArn,
      env,
    });

    // Create scoped GitHub Actions roles for each application repository
    for (const appRepo of appRepos) {
      createApplicationRepoGitHubActions(this, {
        appRepo,
        githubOidcProvider: githubOidcProviderStack.provider,
        cicdAccountId: accountId,
        awsRegion,
        ecrRepository: ecrStack.repository,
        deploymentResourcesKmsKeyArn: encryptionKeyArn,
      });
    }
  }
}
