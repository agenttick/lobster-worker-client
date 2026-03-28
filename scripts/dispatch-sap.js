#!/usr/bin/env node
/**
 * dispatch-sap.js — CLI for dispatching Sap Machine tasks
 *
 * Sap Machine is the LLM-less git+ops executor that runs on EC2 Spot in sub_agent_0.
 * It reads a .ops/directive.json from a branch and executes the declared ops
 * (write, append, delete, shell, commit, push) without needing Claude Code.
 *
 * Usage:
 *   # Dispatch and return immediately (task ID printed)
 *   node scripts/dispatch-sap.js \
 *     --sap-branch sap/task-123 \
 *     --output-branch sub/agent-0/task-123-output \
 *     --prompt "Execute ops on branch sap/task-123"
 *
 *   # Dispatch and wait for completion
 *   node scripts/dispatch-sap.js \
 *     --sap-branch sap/task-123 \
 *     --prompt "Execute ops on branch sap/task-123" \
 *     --wait
 *
 *   # Use EventBridge directly instead of Lambda
 *   node scripts/dispatch-sap.js \
 *     --sap-branch sap/task-123 \
 *     --prompt "..." \
 *     --mode eventbridge
 *
 *   # List recent tasks
 *   node scripts/dispatch-sap.js --list
 *
 * Required .env vars (source account):
 *   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 *
 * Optional .env vars:
 *   WORKER_ID (default: sub_agent_0)
 */

import { dispatchTask, listTasks, waitForTask } from '../src/worker-client.mjs';

function parseArgs(argv) {
  const args = { envOverrides: {} };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    const hasNext = next && !next.startsWith('--');
    switch (key) {
      case 'worker-id':   args.workerId = next; i++; break;
      case 'task-id':     args.taskId = next; i++; break;
      case 'prompt':      args.prompt = next; i++; break;
      case 'sap-branch':  args.sapBranch = next; i++; break;
      case 'output-branch': args.outputBranch = next; i++; break;
      case 'timeout':     args.timeoutMinutes = parseInt(next, 10); i++; break;
      case 'mode':        args.mode = next; i++; break;
      case 'wait':        args.wait = true; break;
      case 'poll-interval': args.pollIntervalMs = parseInt(next, 10) * 1000; i++; break;
      case 'list':        args.list = true; break;
      case 'env': {
        // --env KEY=VALUE
        if (hasNext) {
          const eqIdx = next.indexOf('=');
          if (eqIdx > 0) {
            args.envOverrides[next.slice(0, eqIdx)] = next.slice(eqIdx + 1);
          }
          i++;
        }
        break;
      }
      default: break;
    }
  }
  return args;
}

function formatTask(task) {
  const lines = [
    `  taskId:        ${task.taskId}`,
    `  workerId:      ${task.workerId}`,
    `  status:        ${task.status}`,
    `  createdAt:     ${task.createdAt || '-'}`,
    `  spawnedAt:     ${task.spawnedAt || '-'}`,
    `  startedAt:     ${task.startedAt || '-'}`,
    `  completedAt:   ${task.completedAt || '-'}`,
    `  instanceId:    ${task.ec2InstanceId || '-'}`,
  ];
  if (task.sapBranch) lines.push(`  sapBranch:     ${task.sapBranch}`);
  if (task.outputBranch) lines.push(`  outputBranch:  ${task.outputBranch}`);
  if (task.s3OutputKey) lines.push(`  s3Output:      s3://.../${task.s3OutputKey}`);
  if (task.errorMessage) lines.push(`  error:         ${task.errorMessage}`);
  if (task.output) lines.push(`\n  Output preview:\n  ${task.output.slice(0, 400).replace(/\n/g, '\n  ')}`);
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workerId = args.workerId || process.env.WORKER_ID || 'sub_agent_0';

  // ── List tasks ────────────────────────────────────────────────────────────
  if (args.list) {
    console.log(`\nRecent tasks for worker: ${workerId}`);
    console.log('─'.repeat(60));
    const tasks = await listTasks(workerId, 20);
    if (tasks.length === 0) {
      console.log('  No tasks found');
    } else {
      for (const t of tasks) {
        const age = t.createdAt ? new Date(t.createdAt).toLocaleString() : '-';
        const prompt = (t.prompt || '').slice(0, 55);
        console.log(`  ${(t.taskId || '').slice(0, 8)}  ${String(t.status).padEnd(10)}  ${age}  ${prompt}`);
      }
    }
    return;
  }

  // ── Dispatch ──────────────────────────────────────────────────────────────
  if (!args.prompt) {
    console.error('ERROR: --prompt is required (or use --list to show tasks)');
    console.error('\nUsage:');
    console.error('  node scripts/dispatch-sap.js --prompt "..." [--sap-branch ...] [--wait]');
    console.error('  node scripts/dispatch-sap.js --list');
    process.exit(1);
  }

  console.log(`\nDispatching Sap Machine task to worker: ${workerId}`);
  if (args.sapBranch) console.log(`  sapBranch:   ${args.sapBranch}`);
  if (args.outputBranch) console.log(`  outputBranch: ${args.outputBranch}`);
  console.log(`  prompt:      ${args.prompt.slice(0, 80)}`);
  console.log(`  mode:        ${args.mode || 'lambda'}`);

  const dispatched = await dispatchTask({
    workerId,
    prompt: args.prompt,
    taskId: args.taskId,
    sapBranch: args.sapBranch,
    outputBranch: args.outputBranch,
    envOverrides: args.envOverrides,
    timeoutMinutes: args.timeoutMinutes || 45,
    mode: args.mode || 'lambda',
  });

  console.log('\n✓ Task dispatched:');
  console.log(`  taskId:      ${dispatched.taskId}`);
  console.log(`  status:      ${dispatched.status}`);
  console.log(`  dispatchedAt: ${dispatched.dispatchedAt}`);

  // ── Wait if requested ─────────────────────────────────────────────────────
  if (args.wait) {
    console.log('\nWaiting for task completion (Ctrl+C to cancel)...');
    let lastStatus = null;
    const final = await waitForTask(workerId, dispatched.taskId, {
      pollIntervalMs: args.pollIntervalMs || 15_000,
      onProgress: (task) => {
        if (task.status !== lastStatus) {
          console.log(`  [${new Date().toISOString()}] Status: ${task.status}${task.ec2InstanceId ? ` (${task.ec2InstanceId})` : ''}`);
          lastStatus = task.status;
        }
      },
    });

    console.log(`\n${final.status === 'DONE' ? '✓' : '✗'} Task ${final.status}`);
    console.log(formatTask(final));
  } else {
    console.log(`\nTo poll status:\n  node scripts/poll-status.js --task-id ${dispatched.taskId} --worker-id ${workerId}`);
  }
}

main().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
