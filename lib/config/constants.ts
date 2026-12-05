/**
 * AWS account, region, GitHub and domain constants.
 * Stage and Prod run in the same account as the CI/CD resources.
 */
export const account = '021869131512';
export const awsRegion = 'eu-central-1';
export const githubConnectionArn =
  'arn:aws:codeconnections:eu-central-1:021869131512:connection/67b65629-d0af-4f4c-bb66-df882994a1ef';

// GitHub owner and repository of this infrastructure repo
export const githubOwner = 'dodofarm';
export const githubRepo = 'titanic-mcp-infra';
// Numeric IDs in the GitHub OIDC token subject
export const githubOwnerId = 120017300;
export const githubRepoId = 1484774084;

// CodePipeline names. The GitHub Actions variables INFRA_CDK_PIPELINE_NAME and
// PROD_CDK_PIPELINE_NAME must match them.
export const infrastructurePipelineName = 'TitanicMcpInfrastructurePipeline';
export const productionPipelineName = 'TitanicMcpProductionPipeline';

/** Shared ECR repository. The app repo's ECR_REPOSITORY_NAME variable must match it. */
export const ecrRepositoryName = 'artifacts';

/** Route 53 hosted zone that holds the MCP hostnames. */
export const hostedZone = {
  hostedZoneId: 'Z0736200FJCL6EPW4CWH',
  zoneName: 'dodofarm.net',
};

/** Environment name, used in physical names because both environments share one account. */
export type Environment = 'stage' | 'prod';

/** Public hostname of the MCP server per environment. */
export const mcpHostnames: Record<Environment, string> = {
  stage: 'titanic-mcp-stage.dodofarm.net',
  prod: 'titanic-mcp.dodofarm.net',
};

/**
 * API Gateway stage throttling per environment. Both environments share the account's
 * Lambda concurrency limit (10 until the quota increase lands), so the burst limits add up
 * to that limit.
 */
export const apiThrottling: Record<Environment, { rateLimit: number; burstLimit: number }> = {
  stage: { rateLimit: 10, burstLimit: 2 },
  prod: { rateLimit: 20, burstLimit: 8 },
};

/** Name of the app client that the production pipeline smoke test uses. */
export const smokeTestClientName = 'smoke-test';

/**
 * Cognito app clients, one per consuming team. Each client gets a secret and the
 * client-credentials grant. Removing a name deletes that client and its secret.
 */
export const mcpClientNames: string[] = [smokeTestClientName, 'example-team'];

/**
 * Application repository configuration.
 * Each entry defines a GitHub repo that is allowed to push Docker images to the shared
 * ECR repository.
 */
export interface ApplicationRepo {
  /** GitHub organization or user name */
  readonly org: string;
  /** Numeric GitHub ID of the organization or user */
  readonly orgId: number;
  /** GitHub repository name, also used as the ECR image tag prefix */
  readonly repo: string;
  /** Numeric GitHub ID of the repository */
  readonly repoId: number;
  /** GitHub environment name that the deploy workflow runs in */
  readonly environment: string;
}

/**
 * Application repositories that push artifacts to the CI/CD resources.
 * The CI/CD stage creates a scoped IAM role for each.
 */
export const applicationRepos: ApplicationRepo[] = [
  {
    org: 'dodofarm',
    orgId: githubOwnerId,
    repo: 'titanic-mcp',
    repoId: 1484773799,
    environment: 'prod',
  },
];
