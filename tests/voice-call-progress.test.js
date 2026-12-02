'use strict';

// The caller's screen says what a voice-call task's turn is doing, from the
// tool the turn used last. The screen is a page on a public origin, so a
// tool name only picks one of a fixed list of labels; a tool nobody listed
// reads "Working…", never its own name.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { toolKind, progressOf, PROGRESS_LABELS } = require('../lib/voice-call/progress');

const label = (tool) => PROGRESS_LABELS[toolKind(tool)];

test('each kind of tool has its label; services win over the verbs their tool names share', () => {
  const cases = {
    Read: 'Reading files', Grep: 'Reading files', Glob: 'Reading files',
    Write: 'Editing files', Edit: 'Editing files', MultiEdit: 'Editing files', NotebookEdit: 'Editing files', fileChange: 'Editing files',
    Bash: 'Running a command', commandExecution: 'Running a command',
    WebSearch: 'Searching the web', webSearch: 'Searching the web',
    WebFetch: 'Reading a web page', mcp__plugin_playwright_playwright__browser_navigate: 'Reading a web page',
    'mcp__plugin_Notion_notion__notion-search': 'Checking Notion',
    mcp__gmail__search_threads: 'Checking email',
    mcp__google_calendar__list_events: 'Checking the calendar',
    Task: 'Asking a helper', Agent: 'Asking a helper',
    TodoWrite: 'Planning', TaskCreate: 'Planning', TaskUpdate: 'Planning',
    Skill: 'Using a skill',
    'mcp__polygram-bridge__reply': 'Writing the answer', 'mcp__polygram-bridge__stream': 'Writing the answer',
    'mcp__polygram-bridge__edit_message': 'Writing the answer',
    'mcp__polygram-bridge__ask': 'Asking you in the chat',
    // Not a web search: Claude looking up its own tools.
    ToolSearch: 'Working…',
  };
  for (const [tool, expected] of Object.entries(cases)) assert.equal(label(tool), expected, tool);
});

test('an unknown, empty or odd tool name reads "Working…" and never shows itself', () => {
  for (const tool of ['mcp__agent-org__create_record', 'ScheduleWakeup', 'ExitPlanMode', '', null, undefined, 42, { name: 'Read' }]) {
    assert.equal(label(tool), 'Working…', String(tool));
  }
  const values = Object.values(PROGRESS_LABELS);
  for (const tool of ['Bash rm -rf /', 'Read /home/shumabit/.ssh/id_ed25519', 'mcp__x__/etc/passwd', 'sk-live-0123456789']) {
    const shown = label(tool);
    assert.ok(values.includes(shown), shown);
    assert.ok(!/\/|sk-live|rm -rf/.test(shown), shown);
  }
});

test('progress is the label and the whole seconds since the turn or the hand-over', () => {
  assert.deepEqual(progressOf('reading', 1_000, 13_999), { label: 'Reading files', elapsedS: 12 });
  assert.deepEqual(progressOf('waiting', 5_000, 5_000), { label: 'Waiting to start', elapsedS: 0 });
  assert.deepEqual(progressOf('nonsense', 0, 2_000), { label: 'Working…', elapsedS: 2 });
  // A clock step backwards never shows negative seconds.
  assert.equal(progressOf('thinking', 10_000, 9_000).elapsedS, 0);
});

// A Claude CLI reply often names no turn (the channels reply tool's
// turn_id is undefined): the final-reply hook gives the voice call service
// the head turn's request id, so the task's own reply is captured.
test('the final-reply hook passes the session head turn\'s request id to the voice call service', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'polygram.js'), 'utf8');
  assert.match(src, /voiceCallService\?\.onFinalReplyDelivered\(\{ \.\.\.info, requestId: headRequestIdOf\(pm\?\.get\(info\.sessionKey\)\) \}\)/);
  // A task admitted while earlier background work runs is mixed: the
  // service asks the session's process.
  assert.match(src, /hasBackgroundWork: \(sessionKey\) => pm\?\.get\(sessionKey\)\?\.hasActiveBackgroundWork\?\.\(\) === true,/);
});

test('the daemon feeds progress from the reactions\' own events, wired before pm copies the callbacks', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'polygram.js'), 'utf8');
  const pmAt = src.indexOf('pm = new ProcessManager({');
  for (const hook of ['sdkCallbacks.onToolUse = (sessionKey, toolName, entry) => {', 'sdkCallbacks.onStreamChunk = (sessionKey, partial, entry) => {']) {
    const at = src.indexOf(hook);
    assert.ok(at > 0 && at < pmAt, `${hook} is set before the process manager spreads the callbacks`);
  }
  assert.match(src, /noteCallActivity\(sessionKey, \{ tool: toolName \}, entry\);\n\s+return reactToToolUse\(sessionKey, toolName, entry\);/);
  // Only the head turn's own job request: a person's turn has no voice-call origin.
  assert.match(src, /const requestId = headRequestIdOf\(entry\);\n\s+if \(typeof requestId !== 'string' \|\| !requestId\.startsWith\('voice-call:'\)\) return;/);
  assert.match(src, /const headRequestIdOf = \(entry\) => entry\?\.pendingQueue\?\.\[0\]\?\.context\?\.origin\?\.requestId;/);
  assert.match(src, /voiceCallService\?\.noteActivity\(sessionKey, \{ \.\.\.activity, requestId \}\)/);
});

test('a job turn carries its request id in its dispatch origin, which is how its activity finds the task', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'external-jobs', 'runtime.js'), 'utf8');
  assert.match(src, /origin: \{ kind: 'external-event', eventId: job\.id, requestId: job\.requestId, routeId: job\.routeId \}/);
});
