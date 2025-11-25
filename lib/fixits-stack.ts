import * as path from 'path';
import {
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
  CfnParameter,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as sns from 'aws-cdk-lib/aws-sns';

export class FixitsStack extends Stack {
  public constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const githubWebhookSecret = new CfnParameter(this, 'GitHubWebhookSecret', {
      type: 'String',
      noEcho: true,
      description:
        'Shared secret configured inside the GitHub Action/Webhook that POSTs fixit events. Used for HMAC validation.',
    });

    const runsAdminToken = new CfnParameter(this, 'RunsAdminToken', {
      type: 'String',
      noEcho: true,
      default: '',
      description:
        'Optional admin token required when mutating Fixit run metadata via the /runs endpoints.',
    });


    // System of record for inbound webhook events.
    const eventsTable = new dynamodb.Table(this, 'FixitEvents', {
      partitionKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_IMAGE,
      pointInTimeRecovery: true,
      removalPolicy: RemovalPolicy.DESTROY,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
    });

    eventsTable.addGlobalSecondaryIndex({
      indexName: 'FixitLookup',
      partitionKey: { name: 'fixitId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'timestamp', type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Leaderboard table that stores aggregated stats per Fixit + user.
    const leaderboardTable = new dynamodb.Table(this, 'Leaderboard', {
      partitionKey: { name: 'fixitId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'user', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
    });

    // Per-run metadata table.
    const fixitRunsTable = new dynamodb.Table(this, 'FixitRuns', {
      partitionKey: { name: 'fixitId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
    });

    const fixitEventsBus = new events.EventBus(this, 'FixitEventsBus', {
      eventBusName: `${id}-notifications`,
    });

    const notificationsTopic = new sns.Topic(this, 'FixitAlertsTopic', {
      displayName: 'Fixit High Severity Alerts',
    });

    const lambdaSourcePath = path.join(__dirname, '..', 'lambda');
    const frontendPath = path.join(__dirname, '..', 'frontend');

    const ingestionLambda = new lambda.Function(this, 'IngestionLambda', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(lambdaSourcePath, 'ingestion')),
      environment: {
        EVENTS_TABLE: eventsTable.tableName,
        GITHUB_WEBHOOK_SECRET: githubWebhookSecret.valueAsString,
      },
      timeout: Duration.seconds(10),
    });
    eventsTable.grantReadWriteData(ingestionLambda);

    const leaderboardApiLambda = new lambda.Function(
      this,
      'LeaderboardApiLambda',
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(path.join(lambdaSourcePath, 'leaderboard')),
        environment: {
          LEADERBOARD_TABLE: leaderboardTable.tableName,
          RUNS_TABLE: fixitRunsTable.tableName,
        },
        timeout: Duration.seconds(10),
      }
    );
    leaderboardTable.grantReadData(leaderboardApiLambda);
    fixitRunsTable.grantReadData(leaderboardApiLambda);

    const runsAdminLambda = new lambda.Function(this, 'RunsAdminLambda', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(lambdaSourcePath, 'runs')),
      environment: {
        RUNS_TABLE: fixitRunsTable.tableName,
        RUNS_ADMIN_TOKEN: runsAdminToken.valueAsString,
      },
      timeout: Duration.seconds(10),
    });
    fixitRunsTable.grantReadWriteData(runsAdminLambda);

    const appsyncApi = new appsync.GraphqlApi(this, 'FixitRealtimeApi', {
      name: 'FixitRealtime',
      schema: appsync.SchemaFile.fromAsset(
        path.join(__dirname, '..', 'graphql', 'schema.graphql')
      ),
      authorizationConfig: {
        defaultAuthorization: {
          authorizationType: appsync.AuthorizationType.API_KEY,
        },
      },
      xrayEnabled: true,
    });

    const apiKey = new appsync.CfnApiKey(this, 'FixitRealtimeKey', {
      apiId: appsyncApi.apiId,
    });

    const leaderboardDataSource = appsyncApi.addDynamoDbDataSource(
      'LeaderboardDS',
      leaderboardTable
    );
    leaderboardDataSource.createResolver('LeaderboardQueryResolver', {
      typeName: 'Query',
      fieldName: 'leaderboard',
      requestMappingTemplate: appsync.MappingTemplate.fromFile(
        path.join(__dirname, '..', 'graphql', 'resolver.query.leaderboard.vtl')
      ),
      responseMappingTemplate: appsync.MappingTemplate.fromFile(
        path.join(
          __dirname,
          '..',
          'graphql',
          'resolver.response.leaderboard.vtl'
        )
      ),
    });

    const noopDataSource = appsyncApi.addNoneDataSource('NoopDS');
    noopDataSource.createResolver('PublishLeaderboardUpdateResolver', {
      typeName: 'Mutation',
      fieldName: 'publishLeaderboardUpdate',
      requestMappingTemplate: appsync.MappingTemplate.fromString(
        '{"version":"2018-05-29","payload":$ctx.arguments}'
      ),
      responseMappingTemplate:
        appsync.MappingTemplate.fromString('$ctx.arguments'),
    });

    appsyncApi.createResolver('LeaderboardUpdatedResolver', {
      typeName: 'Subscription',
      fieldName: 'leaderboardUpdated',
      requestMappingTemplate: appsync.MappingTemplate.fromString(
        '{"version":"2018-05-29","payload":{}}'
      ),
      responseMappingTemplate:
        appsync.MappingTemplate.fromString('$ctx.result'),
      dataSource: noopDataSource,
    });

    const updaterLambda = new lambda.Function(
      this,
      'LeaderboardUpdaterLambda',
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(path.join(lambdaSourcePath, 'updater')),
        environment: {
          LEADERBOARD_TABLE: leaderboardTable.tableName,
          APPSYNC_API_URL: appsyncApi.graphqlUrl,
          APPSYNC_API_KEY: apiKey.attrApiKey,
          EVENT_BUS_NAME: fixitEventsBus.eventBusName,
        },
        timeout: Duration.seconds(30),
      }
    );
    eventsTable.grantStreamRead(updaterLambda);
    leaderboardTable.grantReadWriteData(updaterLambda);
    fixitEventsBus.grantPutEventsTo(updaterLambda);
    updaterLambda.addEventSource(
      new lambdaEventSources.DynamoEventSource(eventsTable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 25,
        retryAttempts: 2,
      })
    );

    const highSeverityRule = new events.Rule(this, 'HighSeverityNotificationRule', {
      eventBus: fixitEventsBus,
      eventPattern: {
        detailType: ['LeaderboardUpdate'],
        detail: {
          severity: ['critical', 'high', 'p0', 'p1'],
        },
      },
    });
    highSeverityRule.addTarget(
      new eventTargets.SnsTopic(notificationsTopic, {
        message: events.RuleTargetInput.fromEventPath('$.detail'),
      })
    );

    const httpApi = new apigwv2.HttpApi(this, 'FixitHttpApi', {
      apiName: 'FixitTrackerApi',
      corsPreflight: {
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowOrigins: ['*'],
        allowHeaders: ['*'],
        maxAge: Duration.days(1),
      },
    });

    httpApi.addRoutes({
      path: '/github-event',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'IngestionIntegration',
        ingestionLambda
      ),
    });

    httpApi.addRoutes({
      path: '/leaderboard/{fixitId}',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'LeaderboardIntegration',
        leaderboardApiLambda
      ),
    });

    httpApi.addRoutes({
      path: '/leaderboard',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'LeaderboardListIntegration',
        leaderboardApiLambda
      ),
    });

    httpApi.addRoutes({
      path: '/runs',
      methods: [
        apigwv2.HttpMethod.GET,
        apigwv2.HttpMethod.POST,
        apigwv2.HttpMethod.PUT,
      ],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'RunsCollectionIntegration',
        runsAdminLambda
      ),
    });

    httpApi.addRoutes({
      path: '/runs/{fixitId}',
      methods: [
        apigwv2.HttpMethod.GET,
        apigwv2.HttpMethod.PUT,
        apigwv2.HttpMethod.DELETE,
      ],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'RunsItemIntegration',
        runsAdminLambda
      ),
    });

    const snapshotsBucket = new s3.Bucket(this, 'FixitSnapshotsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Static frontend hosting.
    const siteBucket = new s3.Bucket(this, 'FixitSiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      autoDeleteObjects: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const distribution = new cloudfront.Distribution(
      this,
      'FixitSiteDistribution',
      {
        defaultBehavior: {
          origin: new origins.S3Origin(siteBucket),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        },
      }
    );

    const frontendSources = [
      s3deploy.Source.asset(frontendPath, { exclude: ['config.js'] }),
      s3deploy.Source.data(
        'config.js',
        this.renderFrontendConfig({
          httpApiUrl: httpApi.apiEndpoint,
          appsyncUrl: appsyncApi.graphqlUrl,
          appsyncApiKey: apiKey.attrApiKey,
        })
      ),
    ];

    new s3deploy.BucketDeployment(this, 'FrontendDeployment', {
      sources: frontendSources,
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    const snapshotLambda = new lambda.Function(this, 'LeaderboardSnapshotLambda', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(lambdaSourcePath, 'snapshots')),
      environment: {
        LEADERBOARD_TABLE: leaderboardTable.tableName,
        SNAPSHOT_BUCKET: snapshotsBucket.bucketName,
      },
      timeout: Duration.minutes(2),
    });
    leaderboardTable.grantReadData(snapshotLambda);
    snapshotsBucket.grantWrite(snapshotLambda);

    const snapshotRule = new events.Rule(this, 'NightlySnapshotRule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '6' }),
    });
    snapshotRule.addTarget(new eventTargets.LambdaFunction(snapshotLambda));

    new CfnOutput(this, 'HttpApiUrl', {
      value: httpApi.apiEndpoint,
      description: 'Base URL for HTTP API ingestion + leaderboard routes.',
    });

    new CfnOutput(this, 'AppSyncUrl', {
      value: appsyncApi.graphqlUrl,
      description:
        'GraphQL endpoint for querying/subscribing to leaderboard data.',
    });

    new CfnOutput(this, 'AppSyncApiKey', {
      value: apiKey.attrApiKey,
      description: 'API key for AppSync (rotate in production).',
    });

    new CfnOutput(this, 'LeaderboardSiteUrl', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'CloudFront URL for the static leaderboard web app.',
    });

    new CfnOutput(this, 'AlertsTopicArn', {
      value: notificationsTopic.topicArn,
      description:
        'SNS topic that receives high-severity leaderboard events (subscribe via AWS Chatbot/SNS).',
    });
  }

  private renderFrontendConfig(config: FrontendConfigOptions): string {
    return `window.FIXIT_CONFIG = ${JSON.stringify(
      {
        httpApiBaseUrl: config.httpApiUrl,
        appsyncUrl: config.appsyncUrl,
        appsyncApiKey: config.appsyncApiKey,
      },
      null,
      2
    )};`;
  }
}

interface FrontendConfigOptions {
  httpApiUrl: string;
  appsyncUrl: string;
  appsyncApiKey: string;
}
