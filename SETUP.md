# sub_agent_0 — Setup & AWS Permissions Guide

Cross-account worker infrastructure: SOURCE account dispatches tasks via EventBridge → TARGET account spawns EC2 Spot instances → results flow back.

```
SOURCE (164872287968)          TARGET (547586355204)
 default EB bus                 lobster-worker-bus
   │                              │
   ├─ lobster-dispatch-task   ──► ├─ lobster-worker-spawner (Lambda)
   │     Lambda                   │     └─ EC2 Spot (sap-machine)
   │                              │           └─ puts WorkerReport on worker-bus
   └─ lobster-handle-worker-report │
         Lambda          ◄─────── └─ lobster-worker-reporter (Lambda)
              │                         (cross-account PutEvents → source default)
              └─ lobster-worker-tasks (DynamoDB, source account)
```

---

## Quick Start

### 1. Deploy TARGET stack (sub_agent_0 account)

```bash
cd sub-agents/sub_agent_0

# Set credentials for TARGET account (547586355204)
export AWS_ACCESS_KEY_ID=<sub_agent_0 access key>
export AWS_SECRET_ACCESS_KEY=<sub_agent_0 secret key>
export SOURCE_ACCOUNT_ID=164872287968

# Synthesize
node infra/target-stack.js

# Deploy (uses CDK CLI)
npx cdk deploy --app "node infra/target-stack.js" LobsterWorkerTarget
```

Note the outputs: `WorkerBusArn`, `WorkerSecretArn`, `TaskTableName`.

### 2. Populate secrets in TARGET account

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export GITHUB_TOKEN=ghp_...
export LOBSTER_REPO=https://github.com/YOURUSER/lobster_recursion.git

node scripts/populate-secrets.js
```

### 3. Deploy SOURCE stack (main lobster account)

```bash
# Switch to source account credentials
export AWS_ACCESS_KEY_ID=<source account access key>
export AWS_SECRET_ACCESS_KEY=<source account secret key>
export TARGET_ACCOUNT_ID=547586355204
# Optional: override the target bus ARN if different from default
# export WORKER_TARGET_BUS_ARN=arn:aws:events:us-west-2:547586355204:event-bus/lobster-worker-bus

node infra/source-stack.js

npx cdk deploy --app "node infra/source-stack.js" LobsterWorkerSource
```

### 4. Test the pipeline

```bash
# Dispatch a test task
node scripts/dispatch-sap.js \
  --sap-branch main \
  --prompt "Test: check that sap-machine bootstrap runs correctly" \
  --wait
```

---

## Client Library Usage

```js
import {
  dispatchTask,
  getTask,
  listTasks,
  waitForTask,
  dispatchAndWait,
} from './src/worker-client.mjs';

// Dispatch a Sap Machine task (async, returns immediately)
const { taskId, workerId } = await dispatchTask({
  workerId: 'sub_agent_0',
  prompt: 'Execute ops on branch sap/my-task',
  sapBranch: 'sap/my-task',           // branch with .ops/directive.json
  outputBranch: 'sub/agent-0/output', // where sap-machine pushes results
  timeoutMinutes: 45,
});

// Poll for completion
const task = await waitForTask(workerId, taskId, {
  pollIntervalMs: 15_000,   // check every 15s
  onProgress: (t) => console.log(t.status),
});

// Or dispatch + wait in one call
const result = await dispatchAndWait({
  workerId: 'sub_agent_0',
  prompt: '...',
  sapBranch: 'sap/my-task',
  onProgress: (t) => console.log(t.status),
});

console.log(result.status);       // 'DONE' or 'FAILED'
console.log(result.outputBranch); // branch with output
console.log(result.errorMessage); // set if FAILED
```

The client reads credentials from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in env or `.env`, or falls back to the SDK default chain (IAM role, `~/.aws`).

### CLI Usage

```bash
# Dispatch (fire and forget)
node scripts/dispatch-sap.js --prompt "my task" --sap-branch sap/xyz

# Dispatch and wait
node scripts/dispatch-sap.js --prompt "my task" --sap-branch sap/xyz --wait

# Use EventBridge directly (skip Lambda)
node scripts/dispatch-sap.js --prompt "..." --mode eventbridge

# List recent tasks
node scripts/dispatch-sap.js --list

# Poll a specific task
node scripts/poll-status.js --task-id <uuid> --worker-id sub_agent_0
```

---

## AWS Permissions Reference

### SOURCE account — CDK deployment role

Minimum permissions to deploy the `LobsterWorkerSource` stack:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["cloudformation:*"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["iam:CreateRole","iam:DeleteRole","iam:AttachRolePolicy","iam:DetachRolePolicy","iam:PutRolePolicy","iam:DeleteRolePolicy","iam:GetRole","iam:PassRole","iam:TagRole"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["lambda:CreateFunction","lambda:UpdateFunctionCode","lambda:UpdateFunctionConfiguration","lambda:DeleteFunction","lambda:GetFunction","lambda:AddPermission","lambda:RemovePermission","lambda:InvokeFunction","lambda:TagResource"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["dynamodb:CreateTable","dynamodb:DeleteTable","dynamodb:DescribeTable","dynamodb:UpdateTable","dynamodb:ListTagsOfResource","dynamodb:TagResource"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["events:PutRule","events:DeleteRule","events:PutTargets","events:RemoveTargets","events:DescribeRule","events:PutPermission","events:RemovePermission","events:ListRules","events:ListTargetsByRule"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["s3:CreateBucket","s3:PutBucketPolicy","s3:GetObject","s3:PutObject"], "Resource": "arn:aws:s3:::cdk-*" },
    { "Effect": "Allow", "Action": ["ecr:*"], "Resource": "*" }
  ]
}
```

### SOURCE account — client library runtime role

Permissions needed by the Lambda or IAM user running the client library:

| Permission | Resource | Purpose |
|---|---|---|
| `lambda:InvokeFunction` | `arn:aws:lambda:us-west-2:164872287968:function:lobster-dispatch-task` | dispatch mode: lambda (default) |
| `events:PutEvents` | `arn:aws:events:us-west-2:164872287968:event-bus/default` | dispatch mode: eventbridge |
| `dynamodb:GetItem` | `arn:aws:dynamodb:us-west-2:164872287968:table/lobster-worker-tasks` | getTask() |
| `dynamodb:Query` | `arn:aws:dynamodb:us-west-2:164872287968:table/lobster-worker-tasks` | listTasks() |

Minimal inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:us-west-2:164872287968:function:lobster-dispatch-task"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:Query"],
      "Resource": "arn:aws:dynamodb:us-west-2:164872287968:table/lobster-worker-tasks"
    }
  ]
}
```

### TARGET account — CDK deployment role

Minimum permissions to deploy the `LobsterWorkerTarget` stack:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["cloudformation:*"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["iam:CreateRole","iam:DeleteRole","iam:AttachRolePolicy","iam:DetachRolePolicy","iam:PutRolePolicy","iam:DeleteRolePolicy","iam:GetRole","iam:PassRole","iam:CreateInstanceProfile","iam:DeleteInstanceProfile","iam:AddRoleToInstanceProfile","iam:RemoveRoleFromInstanceProfile","iam:TagRole"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["lambda:CreateFunction","lambda:UpdateFunctionCode","lambda:UpdateFunctionConfiguration","lambda:DeleteFunction","lambda:GetFunction","lambda:AddPermission","lambda:RemovePermission","lambda:InvokeFunction"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["dynamodb:CreateTable","dynamodb:DeleteTable","dynamodb:DescribeTable","dynamodb:UpdateTable","dynamodb:TagResource"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["events:CreateEventBus","events:DeleteEventBus","events:DescribeEventBus","events:PutPermission","events:RemovePermission","events:PutRule","events:DeleteRule","events:PutTargets","events:RemoveTargets","events:ListRules"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["sqs:CreateQueue","sqs:DeleteQueue","sqs:GetQueueAttributes","sqs:SetQueueAttributes","sqs:TagQueue"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["s3:CreateBucket","s3:PutBucketPolicy","s3:PutLifecycleConfiguration","s3:PutBucketEncryption","s3:PutBucketPublicAccessBlock","s3:GetBucketPolicy"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["secretsmanager:CreateSecret","secretsmanager:DeleteSecret","secretsmanager:DescribeSecret","secretsmanager:UpdateSecret","secretsmanager:TagResource"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["ec2:DescribeVpcs","ec2:DescribeSubnets","ec2:DescribeSecurityGroups","ec2:CreateSecurityGroup","ec2:DeleteSecurityGroup","ec2:AuthorizeSecurityGroupEgress","ec2:RevokeSecurityGroupEgress"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["logs:CreateLogGroup","logs:DeleteLogGroup","logs:PutRetentionPolicy","logs:DescribeLogGroups"], "Resource": "*" },
    { "Effect": "Allow", "Action": ["s3:CreateBucket","s3:PutBucketPolicy","s3:GetObject","s3:PutObject"], "Resource": "arn:aws:s3:::cdk-*" }
  ]
}
```

### TARGET account — EC2 instance role (auto-created by CDK)

The `LobsterWorkerInstanceRole` is created by the CDK stack. At runtime, EC2 workers need:

| Permission | Resource | Purpose |
|---|---|---|
| `secretsmanager:GetSecretValue` | `lobster/worker-secrets` ARN | read API keys + repo |
| `dynamodb:GetItem,PutItem,UpdateItem,Query` | `lobster-worker-tasks-547586355204` table | task tracking |
| `s3:PutObject,GetObject` | `{outputBucket}/tasks/*` | store output |
| `events:PutEvents` | `lobster-worker-bus` ARN | report status back |
| `logs:CreateLogStream,PutLogEvents` | `/lobster/worker` log group | worker logs |
| `ec2:TerminateInstances` | own instance (tag-constrained) | self-terminate |
| `sqs:ReceiveMessage,DeleteMessage` | `lobster-worker-message-trigger` queue | wake up on messages |
| AmazonSSMManagedInstanceCore | (managed policy) | SSM session manager |

---

## Cross-Account EventBridge Setup (Key Detail)

The EB-to-EB forwarding requires two explicit permissions:

**1. TARGET bus accepts events from SOURCE account** (set by `WorkerBusSourcePolicy` in target CDK stack):
```json
{
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::164872287968:root" },
  "Action": "events:PutEvents",
  "Resource": "arn:aws:events:us-west-2:547586355204:event-bus/lobster-worker-bus"
}
```

**2. SOURCE default bus accepts WorkerReport events from TARGET account** (set by `DefaultBusTargetAccountPolicy` in source CDK stack):
```json
{
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::547586355204:root" },
  "Action": "events:PutEvents",
  "Resource": "arn:aws:events:us-west-2:164872287968:event-bus/default"
}
```

The `LobsterEventBridgeCrossAcct` IAM role (source account) is assumed by EventBridge itself when forwarding WorkerTask events to the target bus. This is attached to the EB rule target via `role: crossAcctRole`.

---

## .env Variables

```bash
# Source account credentials (client library + source stack deploy)
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...

# Target account credentials (target stack deploy + populate-secrets)
SUB_AGENT_0_AWS_ACCESS_KEY_ID=...
SUB_AGENT_0_SECRET_ACCESS_KEY=...
SUB_AGENT_0_AWS_ACCOUNT_ID=547586355204

# For source stack deploy
TARGET_ACCOUNT_ID=547586355204
# Optional: explicit target bus ARN (defaults to derived from TARGET_ACCOUNT_ID)
# WORKER_TARGET_BUS_ARN=arn:aws:events:us-west-2:547586355204:event-bus/lobster-worker-bus

# For populate-secrets
ANTHROPIC_API_KEY=sk-ant-...
GITHUB_TOKEN=ghp_...
LOBSTER_REPO=https://github.com/YOURUSER/lobster_recursion.git
```

---

## Troubleshooting

**Task stuck in PENDING**: Check EventBridge rule `lobster-to-worker` on source default bus. Verify the TARGET bus policy allows source account PutEvents.

**SPAWNED but no RUNNING**: EC2 launched but bootstrap failed. Check CloudWatch `/lobster/worker` log group in target account.

**No WorkerReport arriving at source**: Check `worker-reporter` Lambda logs in target account. Verify source default bus policy allows target account PutEvents.

**Lambda invocation fails (AccessDenied)**: Ensure the caller has `lambda:InvokeFunction` on `lobster-dispatch-task`.
