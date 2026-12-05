import * as cdk from 'aws-cdk-lib/core';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { AlertTopicStack } from '../../lib/infrastructure/alert-topic-stack.ts';

describe('AlertTopicStack', () => {
  let template: Template;

  beforeEach(() => {
    const app = new cdk.App();
    const stack = new AlertTopicStack(app, 'TestAlertTopic', {
      topicName: 'test-alerts',
    });
    template = Template.fromStack(stack);
  });

  test('creates SNS topic with correct name and no subscriptions', () => {
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'test-alerts',
    });
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  test('enforces SSL on SNS topic', () => {
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sns:Publish',
            Condition: {
              Bool: {
                'aws:SecureTransport': 'false',
              },
            },
            Effect: 'Deny',
            Principal: '*',
            Sid: 'AllowPublishThroughSSLOnly',
          }),
        ]),
      }),
    });
  });

  test('outputs topic ARN', () => {
    template.hasOutput('TopicArn', {
      Description: 'SNS topic ARN for alerts',
    });
  });

  test('lets any publisher in this account publish', () => {
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowOwnerAccountPublishing',
            Effect: 'Allow',
            Action: 'sns:Publish',
            Principal: { AWS: '*' },
            Condition: { StringEquals: { 'AWS:SourceOwner': Match.anyValue() } },
          }),
        ]),
      }),
    });
  });
});
