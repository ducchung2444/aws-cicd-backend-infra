import {
    aws_cloudfront as cloudfront,
    aws_ecr as ecr,
    aws_ecs as ecs,
    aws_logs as logs,
    aws_s3 as s3,
    aws_ec2 as ec2,
    aws_elasticloadbalancingv2 as lbv2,
    aws_cloudfront_origins as cloudfront_origins,
    aws_iam as iam,
    aws_codepipeline as codepipeline,
    aws_codepipeline_actions as codepipeline_actions,
    aws_codebuild as codebuild,
    aws_certificatemanager as certificatemanager,
    aws_route53 as route53,
    aws_route53_targets as route53_targets,
    Duration,
    RemovalPolicy,
    Stack,
    StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import { CODESTAR_CONNECTION_ARN } from "./env";
import { DEPLOYMENT_ENV_CONFIG } from "./constants";

interface BackendCicdProps extends StackProps {
    desiredCount: number;
}

export class BackendCicd extends Stack {
    constructor(scope: Construct, id: string, props: BackendCicdProps) {
        super(scope, id, props);

        const { desiredCount } = props;

        const { recordName, apexZone, owner, repo, branch } =
            DEPLOYMENT_ENV_CONFIG.backend;
        const domainName = `${recordName}.${apexZone}`;

        /**
         * base network resources
         */
        const hostedZone = route53.HostedZone.fromLookup(this, "hosted-zone", {
            domainName: apexZone,
        });

        const vpc = new ec2.Vpc(this, "vpc", {
            vpcName: "aws-backend-cicd-pipeline-vpc",
            ipAddresses: ec2.IpAddresses.cidr("172.16.0.0/16"),
            maxAzs: 2,
            subnetConfiguration: [
                {
                    name: "public",
                    subnetType: ec2.SubnetType.PUBLIC,
                    cidrMask: 24,
                },
                {
                    name: "private",
                    subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
                    cidrMask: 24,
                },
            ],
            natGateways: 0,
        });

        const loggingBucket = new s3.Bucket(this, "logging-bucket", {
            bucketName: "ndc-cdk-logging-bucket",
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            removalPolicy: RemovalPolicy.DESTROY,
            // adds a Lambda-backed custom resource that lists and deletes all objects/versions/delete markers before the bucket itself is deleted
            autoDeleteObjects: true,
            // ensures you own the delivered log objects (or at least have full control), so the purge can actually delete them.
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
        });
        /**
         * Certificates
         */
        const certificate = new certificatemanager.Certificate(
            this,
            "https-certificate",
            {
                domainName: apexZone,
                subjectAlternativeNames: [`*.${apexZone}`],
                validation:
                    certificatemanager.CertificateValidation.fromDns(
                        hostedZone
                    ),
            }
        );

        const cloudfrontCert =
            certificatemanager.Certificate.fromCertificateArn(
                this,
                "cloudfront-cert",
                "arn:aws:acm:us-east-1:984412682084:certificate/0a82dc6d-965b-432d-aa97-7b2fd82b3c4a"
            );

        const lbSecurityGroup = new ec2.SecurityGroup(
            this,
            "load-balancer-security-group",
            {
                vpc: vpc,
                allowAllOutbound: true,
            }
        );
        lbSecurityGroup.addIngressRule(
            ec2.Peer.anyIpv4(),
            ec2.Port.tcp(80),
            "Allow inbound traffic on port 80"
        );
        lbSecurityGroup.addIngressRule(
            ec2.Peer.anyIpv4(),
            ec2.Port.tcp(443),
            "Allow inbound traffic on port 443"
        );

        const loadBalancer = new lbv2.ApplicationLoadBalancer(
            this,
            "load-balancer",
            {
                loadBalancerName: "aws-backend-cicd-pipeline-lb",
                vpc: vpc,
                vpcSubnets: {
                    subnetType: ec2.SubnetType.PUBLIC,
                },
                internetFacing: true,
                securityGroup: lbSecurityGroup,
            }
        );
        loadBalancer.logAccessLogs(loggingBucket, "load-balancer/aws-cicd-backend");

        loadBalancer.addListener("http-listener", {
            port: 80,
            protocol: lbv2.ApplicationProtocol.HTTP,
            defaultAction: lbv2.ListenerAction.redirect({
                protocol: lbv2.ApplicationProtocol.HTTPS,
                port: "443",
            }),
        });

        const httpsListener = loadBalancer.addListener("https-listener", {
            port: 443,
            protocol: lbv2.ApplicationProtocol.HTTPS,
            certificates: [certificate],
            sslPolicy: lbv2.SslPolicy.TLS12,
            defaultAction: lbv2.ListenerAction.fixedResponse(404, {
                contentType: "text/plain",
                messageBody:
                    "please request to the correct URL: https://" + domainName,
            }),
        });

        /**
         * ECS
         */
        const backendEcrRepo = new ecr.Repository(this, "backend-ecr-repo", {
            repositoryName: "aws-backend-cicd-pipeline-backend-ecr-repo",
            removalPolicy: RemovalPolicy.DESTROY,
        });

        const cluster = new ecs.Cluster(this, "cluster", {
            vpc: vpc,
            clusterName: "aws-backend-cicd-pipeline-cluster",
            enableFargateCapacityProviders: true,
        });

        const backendTaskDefinition = new ecs.FargateTaskDefinition(
            this,
            "backend-task-definition",
            {
                family: "aws-backend-cicd-pipeline-backend-task-definition",
                cpu: 256,
                memoryLimitMiB: 512,
            }
        );

        const backendTaskDefeitionLogGroup = new logs.LogGroup(
            this,
            "backend-task-definition-log-group",
            {
                logGroupName: "/aws-backend-cicd-pipeline/backend",
                removalPolicy: RemovalPolicy.DESTROY,
            }
        );

        backendTaskDefinition.addContainer("backend-container", {
            image: ecs.ContainerImage.fromEcrRepository(
                backendEcrRepo,
                "latest"
            ),
            portMappings: [
                {
                    containerPort: 8000,
                },
            ],
            logging: ecs.LogDriver.awsLogs({
                logGroup: backendTaskDefeitionLogGroup,
                streamPrefix: "prod",
            }),
            stopTimeout: Duration.minutes(2),
        });

        const securityGroup = new ec2.SecurityGroup(this, "security-group", {
            vpc: vpc,
            allowAllOutbound: true,
        });
        securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(8000), "Allow inbound traffic on port 8000 from load balancer");

        const backendService = new ecs.FargateService(this, "backend-service", {
            cluster: cluster,
            serviceName: "aws-backend-cicd-pipeline-backend-service",
            taskDefinition: backendTaskDefinition,
            capacityProviderStrategies: [
                {
                    capacityProvider: "FARGATE_SPOT",
                    weight: 1,
                },
            ],
            deploymentController: {
                type: ecs.DeploymentControllerType.ECS,
            },
            deploymentStrategy: ecs.DeploymentStrategy.BLUE_GREEN, // v2.209.0
            desiredCount: desiredCount,
            assignPublicIp: true,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
            minHealthyPercent: 100,
            maxHealthyPercent: 200,
            bakeTime: Duration.minutes(1), // v2.209.0
            securityGroups: [securityGroup],
        });

        const backendBlueTargetGroup = new lbv2.ApplicationTargetGroup(
            this,
            "backend-blue-target-group",
            {
                targetGroupName: "flask-backend-blue-target-group",
                vpc: vpc,
                port: 8000,
                protocol: lbv2.ApplicationProtocol.HTTP,
                targetType: lbv2.TargetType.IP,
                healthCheck: {
                    path: "/healthz",
                },
            }
        );

        const backendGreenTargetGroup = new lbv2.ApplicationTargetGroup(
            this,
            "backend-green-target-group",
            {
                targetGroupName: "flask-backend-green-target-group",
                vpc: vpc,
                port: 8000,
                protocol: lbv2.ApplicationProtocol.HTTP,
                targetType: lbv2.TargetType.IP,
                healthCheck: {
                    path: "/healthz",
                },
            }
        );

        const backendAlbRule = new lbv2.ApplicationListenerRule(
            this,
            "backend-alb-rule",
            {
                listener: httpsListener,
                priority: 1,
                conditions: [lbv2.ListenerCondition.hostHeaders([domainName])],
                targetGroups: [backendBlueTargetGroup, backendGreenTargetGroup],
            }
        );
        backendAlbRule.configureAction(
            lbv2.ListenerAction.weightedForward([
                {
                    targetGroup: backendBlueTargetGroup,
                    weight: 1,
                },
                {
                    targetGroup: backendGreenTargetGroup,
                    weight: 0,
                },
            ])
        );

        const loadBalancerTarget = backendService.loadBalancerTarget({
            containerName: "backend-container",
            containerPort: 8000,
            alternateTarget: new ecs.AlternateTarget("alternate-green-target", {
                alternateTargetGroup: backendGreenTargetGroup,
                productionListener:
                    ecs.ListenerRuleConfiguration.applicationListenerRule(
                        backendAlbRule
                    ),
            }),
        });

        loadBalancerTarget.attachToApplicationTargetGroup(
            backendBlueTargetGroup
        );

        const backendCloudFrontDistribution = new cloudfront.Distribution(
            this,
            "backend-cloudfront-distribution",
            {
                defaultBehavior: {
                    origin: new cloudfront_origins.LoadBalancerV2Origin(
                        loadBalancer
                    ),
                    originRequestPolicy:
                        cloudfront.OriginRequestPolicy
                            .ALL_VIEWER_AND_CLOUDFRONT_2022,
                    viewerProtocolPolicy:
                        cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                },
                enableLogging: true,
                logBucket: loggingBucket,
                logFilePrefix: "backend-cloudfront-distribution/aws-cicd-backend",
                certificate: cloudfrontCert,
                domainNames: [domainName],
                priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
            }
        );

        new route53.ARecord(this, "backend-cloudfront-distribution-record", {
            recordName: domainName,
            zone: hostedZone,
            target: route53.RecordTarget.fromAlias(
                new route53_targets.CloudFrontTarget(
                    backendCloudFrontDistribution
                )
            ),
        });

        const codebuildRole = new iam.Role(this, "codebuild-role", {
            roleName: "aws-backend-cicd-pipeline-codebuild-role",
            assumedBy: new iam.ServicePrincipal("codebuild.amazonaws.com"),
        });

        codebuildRole.addManagedPolicy(
            iam.ManagedPolicy.fromAwsManagedPolicyName(
                "AWSCodeBuildDeveloperAccess"
            )
        );

        codebuildRole.addToPolicy(
            new iam.PolicyStatement({
                actions: ["ecr:*", "ecs:*"],
                resources: ["*"],
            })
        );

        // pipeline
        const sourceOutputBackend = new codepipeline.Artifact();
        const sourceActionBackend =
            new codepipeline_actions.CodeStarConnectionsSourceAction({
                actionName: "Github_Source",
                owner: owner,
                branch: branch,
                repo: repo,
                output: sourceOutputBackend,
                connectionArn: CODESTAR_CONNECTION_ARN,
            });

        const buildOutputBackend = new codepipeline.Artifact();
        const buildProjectBackend = new codebuild.PipelineProject(
            this,
            "build-project-backend",
            {
                projectName: "aws-backend-cicd-pipeline-build-project-backend",
                role: codebuildRole,
                description: "Build flask app",
                environment: {
                    buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2023_5,
                    privileged: true,
                },
                environmentVariables: {
                    ECR_REPO_URI: { value: backendEcrRepo.repositoryUri },
                },
                buildSpec: codebuild.BuildSpec.fromAsset(
                    "assets/build-spec/backend.yml"
                ),
            }
        );

        const backendPipeline = new codepipeline.Pipeline(
            this,
            "backend-pipeline",
            {
                pipelineName: "aws-backend-cicd-pipeline-backend-pipeline",
                stages: [
                    {
                        stageName: "Source",
                        actions: [sourceActionBackend],
                    },
                    {
                        stageName: "Build",
                        actions: [
                            new codepipeline_actions.CodeBuildAction({
                                actionName: "Build_Docker_Backend_Image",
                                project: buildProjectBackend,
                                input: sourceOutputBackend,
                                outputs: [buildOutputBackend],
                            }),
                        ],
                    },
                    {
                        stageName: "Deploy",
                        actions: [
                            new codepipeline_actions.EcsDeployAction({
                                actionName: "ECS_BlueGreen",
                                service: backendService,
                                input: buildOutputBackend,
                                deploymentTimeout: Duration.minutes(10),
                            }),
                        ],
                    },
                ],
            }
        );
        backendPipeline.artifactBucket.applyRemovalPolicy(
            RemovalPolicy.DESTROY
        );
    }
}
