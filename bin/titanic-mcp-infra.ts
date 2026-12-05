#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { AwsSolutionsChecks } from 'cdk-nag';
import { SharedKmsKeyStack } from '../lib/infrastructure/shared-kms-key-stack.ts';
import { InfrastructurePipelineStack } from '../lib/pipeline/infrastructure-pipeline-stack.ts';
import { ProductionPipelineStack } from '../lib/pipeline/production-pipeline-stack.ts';
import {
  account,
  awsRegion,
  githubConnectionArn,
  githubOwner,
  githubOwnerId,
  githubRepo,
  githubRepoId,
  applicationRepos,
} from '../lib/config/constants.ts';

const app = new cdk.App();

// Add CDK Nag checks to all stacks
cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

const keyAlias = 'cicd-shared';
const env = { account, region: awsRegion };

/**
 * Shared KMS Key Stack
 * A single KMS key used by all pipelines (artifact encryption) and the ECR repository.
 *
 * This stack must be deployed once before the pipelines can self-mutate.
 * After that, the pipelines manage themselves.
 */
const sharedKmsKeyStack = new SharedKmsKeyStack(app, 'SharedKmsKey', {
  kmsDescription: 'Shared KMS key for pipeline artifacts and ECR images',
  keyAlias,
  allowedDecryptAccountIds: [account],
  env,
  description: 'Shared KMS key for pipeline artifacts and ECR images',
});

/**
 * Infrastructure Pipeline Stack
 * Deploys CicdStage with the shared CI/CD resources (ECR, GitHub OIDC and roles).
 * Triggered on infrastructure code changes.
 */
const infrastructurePipeline = new InfrastructurePipelineStack(app, 'InfrastructurePipeline', {
  githubOwner,
  githubOwnerId,
  githubRepo,
  githubRepoId,
  connectionArn: githubConnectionArn,
  accountId: account,
  awsRegion,
  applicationRepos,
  encryptionKeyAlias: `alias/${keyAlias}`,
  env,
  description: 'CDK Pipeline for infrastructure deployments',
});
infrastructurePipeline.addStackDependency(sharedKmsKeyStack);

/**
 * Production Pipeline Stack
 * Stage -> smoke test -> manual approval -> Prod.
 * Deploys the MCP server from the committed version manifest.
 * Triggered by the deploy workflow after an app repo commits a manifest update.
 */
const productionPipeline = new ProductionPipelineStack(app, 'ProductionPipeline', {
  githubOwner,
  githubRepo,
  connectionArn: githubConnectionArn,
  accountId: account,
  awsRegion,
  encryptionKeyAlias: `alias/${keyAlias}`,
  env,
  description: 'CDK Pipeline for application deployments (version manifest driven)',
});
productionPipeline.addStackDependency(sharedKmsKeyStack);
