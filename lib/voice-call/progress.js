/**
 * What a voice call's task is doing, for the caller's screen.
 *
 * The screen is a page on a public origin, so progress is a label from a
 * fixed list and a whole number of seconds: never a tool's name, its
 * arguments, a path, a command or any text of the turn. A tool name only
 * selects a label; one that matches nothing reads "Working…".
 */

'use strict';

const PROGRESS_LABELS = Object.freeze({
  waiting: 'Waiting to start',
  paused: 'Waiting: the chat is paused',
  thinking: 'Thinking…',
  writing: 'Writing the answer',
  asking: 'Asking you in the chat',
  notion: 'Checking Notion',
  mail: 'Checking email',
  calendar: 'Checking the calendar',
  search: 'Searching the web',
  browse: 'Reading a web page',
  command: 'Running a command',
  helper: 'Asking a helper',
  planning: 'Planning',
  skill: 'Using a skill',
  reading: 'Reading files',
  editing: 'Editing files',
  working: 'Working…',
});

// Tool name (lower case) → kind; the first match wins, so a service comes
// before the verbs its tool names share (notion-search is Notion, not the
// web). polygram's own channel tools end in __reply, __stream, __ask, ….
const RULES = [
  ['working', /^toolsearch$/],
  ['writing', /(^|__)(reply|stream|edit_message)$|send_?message/],
  ['asking', /(^|__)ask$/],
  ['notion', /notion/],
  ['mail', /gmail|(^|[_-])mail/],
  ['calendar', /calendar/],
  ['search', /search/],
  ['browse', /fetch|browser|navigate|playwright/],
  ['command', /bash|shell|exec|command|terminal/],
  ['helper', /^(task|agent)$/],
  ['planning', /todo|^task(create|update|list|get)$/],
  ['skill', /skill/],
  ['reading', /read|grep|glob/],
  ['editing', /write|edit|notebook|patch|filechange/],
];

/** The activity kind a tool's name stands for. */
function toolKind(toolName) {
  if (typeof toolName !== 'string' || !toolName) return 'working';
  const name = toolName.toLowerCase();
  for (const [kind, pattern] of RULES) if (pattern.test(name)) return kind;
  return 'working';
}

/**
 * The progress the page shows: the label of `kind` and the whole seconds
 * since `since`.
 * @returns {{ label: string, elapsedS: number }}
 */
function progressOf(kind, since, now) {
  const label = PROGRESS_LABELS[kind] || PROGRESS_LABELS.working;
  return { label, elapsedS: Math.max(0, Math.floor((now - since) / 1000)) };
}

module.exports = { toolKind, progressOf, PROGRESS_LABELS };
