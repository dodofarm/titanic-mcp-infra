import * as cdk from 'aws-cdk-lib/core';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Construct } from 'constructs';
import { AlertTopicStack } from '../infrastructure/alert-topic-stack.ts';
import { McpServerStack } from '../infrastructure/mcp-server-stack.ts';
import type { Environment } from '../config/constants.ts';
import { getImageArtifact } from '../config/version-manifest.ts';

/**
 * Context key that leaves out the MCP server stack. Use it only before the app repo has
 * published its first image: the stack needs that image from the version manifest.
 */
export const SKIP_MCP_SERVER_CONTEXT = 'skipMcpServer';

export interface EnvironmentStageProps extends cdk.StageProps {
  /**
   * Environment name ('stage' or 'prod')
   */
  readonly environment: Environment;
}

/**
 * Stage containing the application workload stacks for one environment: the alert topic
 * and the MCP server, which consumes the version manifest.
 */
export class EnvironmentStage extends cdk.Stage {
  public readonly environment: Environment;
  /** The MCP server stack, or undefined when skipped with `-c skipMcpServer=true`. */
  public readonly mcpServer?: McpServerStack;

  constructor(scope: Construct, id: string, props: EnvironmentStageProps) {
    super(scope, id, props);
    this.environment = props.environment;

    cdk.Aspects.of(this).add(new AwsSolutionsChecks({ verbose: true }));

    const alertTopic = new AlertTopicStack(this, 'AlertTopic', {
      topicName: `titanic-mcp-alerts-${props.environment}`,
    });

    const skip = this.node.tryGetContext(SKIP_MCP_SERVER_CONTEXT);
    if (skip === true || skip === 'true') {
      cdk.Annotations.of(alertTopic).addWarningV2(
        'titanic-mcp:skipMcpServer',
        `${id}/McpServer is skipped because -c ${SKIP_MCP_SERVER_CONTEXT}=true is set. ` +
          'Use this only until the first image is in version-manifests/latest.json.'
      );
      return;
    }

    this.mcpServer = new McpServerStack(this, 'McpServer', {
      environment: props.environment,
      image: getImageArtifact('titanic-mcp', 'titanic-mcp', 'titanic-mcp'),
      alertTopic: alertTopic.topic,
    });
  }
}
