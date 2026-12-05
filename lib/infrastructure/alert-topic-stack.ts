import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface AlertTopicStackProps extends cdk.StackProps {
  /**
   * The name of the SNS topic
   * @example 'titanic-mcp-alerts-prod'
   */
  readonly topicName: string;
}

/**
 * CDK Stack that creates the SNS topic that alarms and ECR scan findings publish to.
 * It has no subscriptions. Subscribe an email address, chat webhook or pager to receive alerts.
 */
export class AlertTopicStack extends cdk.Stack {
  public readonly topic: sns.ITopic;

  constructor(scope: Construct, id: string, props: AlertTopicStackProps) {
    super(scope, id, props);

    this.topic = new sns.Topic(this, 'AlertTopic', {
      topicName: props.topicName,
      displayName: 'Titanic MCP alerts',
      enforceSSL: true,
    });

    // Re-add default policy since setting enforceSSL above removes it
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowOwnerAccountPublishing',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        conditions: { StringEquals: { 'AWS:SourceOwner': this.account } },
      })
    );

    new cdk.CfnOutput(this, 'TopicArn', {
      value: this.topic.topicArn,
      description: 'SNS topic ARN for alerts',
    });
  }
}
