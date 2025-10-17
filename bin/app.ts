import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { BackendCicd } from '../lib/backend-cicd';
import { ACCOUNT, REGION } from '../lib/env';

const app = new cdk.App();
new BackendCicd(app, 'backend-cicd', {
    env: { account: ACCOUNT, region: REGION },
    desiredCount: Number(app.node.tryGetContext('desiredCount')), // first deploy with 0 desired count, wait for codepipeline first, then deploy with 1 desired count
});
