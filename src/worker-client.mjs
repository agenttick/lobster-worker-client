/**
 * worker-client.mjs — Client library for the lobster cross-account worker system
 *
 * Runs in the SOURCE account (main/lobster, 164872287968), us-west-2.
 *
 * Provides:
 *   dispatchTask(options)          → { taskId, workerId, status, dispatchedAt }
 *   getTask(workerId, taskId)      → task object or null
 *   listTasks(workerId, limit)     → array of task objects
 *   waitForTask(workerId, taskId, opts) → task object when terminal (DONE/FAILED)
 *   dispatchAndWait(options)       → task object when terminal
 *
 * Dispatch path: invokes lobster-dispatch-task Lambda (handles DynamoDB + EventBridge).
 * Status path:   queries lobster-worker-tasks DynamoDB table in source account.
 *
 * Credentials: reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY from environment
 * or from the .env file at the lobster_recursion root. Falls back to default
 * AWS SDK credential chain (IAM role, ~/.aws, etc.).
 */

import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import {
  LambdaClient,
  InvokeCommand,
} from '@aws-sdk/client-lambda';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');

// ── Config constants ──────────────────────────────────────────────────────────
const REGION = 'us-west-2';
const TASK_TABLE = 'lobster-worker-tasks';
const DISPATCH_LAMBDA = 'lobster-dispatch-task';
const SOURCE_BUS = 'default';
const DEFAULT_TIMEOUT_MINUTES = 45;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_MAX_WAIT_MS = 3 * 60 * 60 * 1000; // 3 hours

// ── Env loader ────────────────────────────────────────────────────────────────
function loadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!existsSync(envPath)) return {};
  const env = {};
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function buildCredentials(dotenv) {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID || dotenv.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || dotenv.AWS_SECRET_ACCESS_KEY;
  if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey };
  return undefined; // fall back to SDK credential chain (IAM role, ~/.aws, etc.)
}

// ── AWS clients (lazy-initialized) ───────────────────────────────────────────
let _ddb = null;
let _lambda = null;
let _eb = null;

function getDdb() {
  if (!_ddb) {
    const dotenv = loadDotEnv();
    const credentials = buildCredentials(dotenv);
    _ddb = new DynamoDBClient({ region: REGION, ...(credentials ? { credentials } : {}) });
  }
  return _ddb;
}

function getLambdaClient() {
  if (!_lambda) {
    const dotenv = loadDotEnv();
    const credentials = buildCredentials(dotenv);
    _lambda = new LambdaClient({ region: REGION, ...(credentials ? { credentials } : {}) });
  }
  return _lambda;
}

function getEbClient() {
  if (!_eb) {
    const dotenv = loadDotEnv();
    const credentials = buildCredentials(dotenv);
    _eb = new EventBridgeClient({ region: REGION, ...(credentials ? { credentials } : {}) });
  }
  return _eb;
}

// ── DynamoDB helpers ──────────────────────────────────────────────────────────
function unwrap(item) {
  if (!item) return null;
  const result = {};
  for (const [key, val] of Object.entries(item)) {
    result[key] = val.S ?? val.N ?? val.BOOL ?? val.NULL ?? null;
  }
  return result;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Dispatch a Sap Machine task via the lobster-dispatch-task Lambda.
 *
 * @param {object} options
 * @param {string} options.workerId          — e.g. "sub_agent_0"
 * @param {string} options.prompt            — natural-language task for Claude
 * @param {string} [options.taskId]          — optional; auto-generated if omitted
 * @param {string} [options.sapBranch]       — branch containing .ops/directive.json
 * @param {string} [options.outputBranch]    — where sap-machine writes its output
 * @param {object} [options.envOverrides]    — key/value env overrides for the worker
 * @param {number} [options.timeoutMinutes]  — max EC2 run time (default: 45)
 * @param {'lambda'|'eventbridge'} [options.mode] — dispatch via Lambda (default) or EB direct
 * @returns {Promise<{taskId, workerId, status, dispatchedAt}>}
 */
export async function dispatchTask(options) {
  const {
    workerId,
    prompt,
    taskId = randomUUID(),
    sapBranch,
    outputBranch,
    envOverrides = {},
    timeoutMinutes = DEFAULT_TIMEOUT_MINUTES,
    mode = 'lambda',
  } = options;

  if (!workerId) throw new Error('workerId is required');
  if (!prompt) throw new Error('prompt is required');

  if (mode === 'eventbridge') {
    return _dispatchViaEventBridge({ taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes });
  }

  return _dispatchViaLambda({ taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes });
}

async function _dispatchViaLambda({ taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes }) {
  const payload = JSON.stringify({ taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes });
  const result = await getLambdaClient().send(new InvokeCommand({
    FunctionName: DISPATCH_LAMBDA,
    InvocationType: 'RequestResponse',
    Payload: Buffer.from(payload),
  }));

  if (result.FunctionError) {
    const body = Buffer.from(result.Payload).toString('utf8');
    throw new Error(`Lambda dispatch failed (${result.FunctionError}): ${body}`);
  }

  const response = JSON.parse(Buffer.from(result.Payload).toString('utf8'));
  if (response.errorMessage) throw new Error(`Lambda error: ${response.errorMessage}`);
  return response;
}

async function _dispatchViaEventBridge({ taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes }) {
  const now = new Date().toISOString();
  const detail = { taskId, workerId, prompt, sapBranch, outputBranch, envOverrides, timeoutMinutes, dispatchedAt: now };
  const result = await getEbClient().send(new PutEventsCommand({
    Entries: [{
      Source: 'lobster.main',
      DetailType: 'WorkerTask',
      EventBusName: SOURCE_BUS,
      Detail: JSON.stringify(detail),
    }],
  }));
  const failed = result.Entries.filter(e => e.ErrorCode);
  if (failed.length > 0) throw new Error(`PutEvents failed: ${JSON.stringify(failed[0])}`);
  return { taskId, workerId, status: 'PENDING', dispatchedAt: now };
}

/**
 * Get a single task by ID from DynamoDB (source account).
 *
 * @param {string} workerId
 * @param {string} taskId
 * @returns {Promise<object|null>} task or null if not found
 */
export async function getTask(workerId, taskId) {
  const result = await getDdb().send(new GetItemCommand({
    TableName: TASK_TABLE,
    Key: { workerId: { S: workerId }, taskId: { S: taskId } },
  }));
  return result.Item ? unwrap(result.Item) : null;
}

/**
 * List recent tasks for a worker (most recent first).
 *
 * @param {string} workerId
 * @param {number} [limit=20]
 * @returns {Promise<object[]>}
 */
export async function listTasks(workerId, limit = 20) {
  const result = await getDdb().send(new QueryCommand({
    TableName: TASK_TABLE,
    KeyConditionExpression: 'workerId = :w',
    ExpressionAttributeValues: { ':w': { S: workerId } },
    ScanIndexForward: false,
    Limit: limit,
  }));
  return (result.Items || []).map(unwrap);
}

/**
 * Poll DynamoDB until the task reaches a terminal state (DONE or FAILED)
 * or the timeout is exceeded.
 *
 * @param {string} workerId
 * @param {string} taskId
 * @param {object} [opts]
 * @param {number} [opts.pollIntervalMs=15000]    — how often to poll
 * @param {number} [opts.maxWaitMs=10800000]      — max total wait (default 3h)
 * @param {function} [opts.onProgress]            — called with task object on each poll
 * @returns {Promise<object>} final task object
 */
export async function waitForTask(workerId, taskId, opts = {}) {
  const {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
    onProgress = null,
  } = opts;

  const deadline = Date.now() + maxWaitMs;
  const terminal = new Set(['DONE', 'FAILED']);

  while (Date.now() < deadline) {
    const task = await getTask(workerId, taskId);
    if (!task) throw new Error(`Task not found: workerId=${workerId} taskId=${taskId}`);

    if (onProgress) onProgress(task);
    if (terminal.has(task.status)) return task;

    await _sleep(pollIntervalMs);
  }

  throw new Error(`Timed out waiting for task ${taskId} after ${maxWaitMs / 1000}s`);
}

/**
 * Dispatch a task and wait for it to complete.
 * Combines dispatchTask + waitForTask.
 *
 * @param {object} options — same as dispatchTask, plus waitForTask opts:
 *   pollIntervalMs, maxWaitMs, onProgress
 * @returns {Promise<object>} terminal task object
 */
export async function dispatchAndWait(options) {
  const {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
    onProgress = null,
    ...dispatchOptions
  } = options;

  const dispatched = await dispatchTask(dispatchOptions);
  const { taskId, workerId } = dispatched;
  return waitForTask(workerId, taskId, { pollIntervalMs, maxWaitMs, onProgress });
}

// ── Internal helpers ──────────────────────────────────────────────────────────
function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
