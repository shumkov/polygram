/**
 * STUB — canned task results for testing the phone experience.
 *
 * Enabled only by POLYGRAM_TALK_STUB_TASKS=1. A task the talker hands over
 * with ask_agent is accepted and, after `delayMs`, "done" with a fixed
 * result that names the task, so the page's result polling and the spoken
 * result at a pause can be tried before any real agent work exists. Nothing
 * here reaches the polygram daemon or the chat. The real path (IPC
 * call_submit / call_status) replaces this module.
 */

'use strict';

const DEFAULT_DELAY_MS = 4_000;
const MAX_TASK_ECHO_CHARS = 120;

function cannedResult(task) {
  const echo = task.length > MAX_TASK_ECHO_CHARS ? `${task.slice(0, MAX_TASK_ECHO_CHARS)}…` : task;
  return `This is a test result for the task "${echo}". In the real version Shumabit does this task and posts the details in the chat.`;
}

/**
 * @param {object} [opts]
 * @param {number} [opts.delayMs]
 * @param {Function} [opts.setTimer]   setTimeout
 * @param {Function} [opts.clearTimer] clearTimeout
 * @param {() => number} [opts.now]   Date.now
 */
function createStubTasks({ delayMs = DEFAULT_DELAY_MS, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now } = {}) {
  return {
    /** Adds a pending task to the call; returns its id. */
    submit(call, task) {
      call.taskCount += 1;
      const taskId = `t${call.taskCount}`;
      // submittedAt as on the real path: the talker's "still working" needs it.
      const entry = { state: 'pending', result: null, timer: null, submittedAt: now() };
      entry.timer = setTimer(() => {
        entry.timer = null;
        entry.state = 'done';
        entry.result = cannedResult(task);
      }, delayMs);
      entry.timer?.unref?.();
      call.tasks.set(taskId, entry);
      return taskId;
    },
    /** @returns {?{ state: string, result?: string }} */
    status(call, taskId) {
      const entry = call.tasks.get(taskId);
      if (!entry) return null;
      return entry.state === 'done' ? { state: 'done', result: entry.result } : { state: entry.state };
    },
    /** Stops the call's pending timers (the call ended). */
    cancel(call) {
      for (const entry of call.tasks.values()) {
        if (entry.timer) clearTimer(entry.timer);
        entry.timer = null;
      }
    },
  };
}

module.exports = { createStubTasks, cannedResult };
