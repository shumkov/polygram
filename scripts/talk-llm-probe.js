#!/usr/bin/env node
/**
 * talk-llm-probe — first-token latency of the voice call's talker, measured
 * through the real custom-LLM pass-through against the real CLIProxy.
 *
 *   node scripts/talk-llm-probe.js [--runs 3] [--bot shumabit]
 *        [--cliproxy-config /etc/polygram/shumabit-claude-proxy.json] [--model claude-haiku-5-5]
 *
 * Run on the VPS as the bot's user (it reads the CLIProxy client config).
 * It starts the talk server in this process on 127.0.0.1 with a stand-in
 * daemon and ElevenLabs token minter (nothing reaches the daemon, Telegram
 * or ElevenLabs), opens one call, and sends ElevenLabs-shaped requests:
 * Russian and English, a plain turn and a turn that should call ask_agent.
 * It prints, per case, the time to the first streamed text or tool call and
 * to the end, plus what came back, so a talker that names itself Claude or
 * misses the tool is visible. Target (spec, verification 4): p50 ≤ 1.2 s for
 * plain turns. Each run is one CLIProxy request on the shared subscription.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTalkServer } = require('../lib/talk/server');

const ROOT = path.join(__dirname, '..');
const PLAIN_TARGET_MS = 1200;

// The tools ElevenLabs offers the talker: its client tool and system tools.
const TOOLS = [
  { type: 'function', function: { name: 'ask_agent', description: JSON.parse(fs.readFileSync(path.join(ROOT, 'voice-call', 'ask-agent-tool.json'), 'utf8')).tool_config.description, parameters: { type: 'object', required: ['task'], properties: { task: { type: 'string', description: 'The task, self-contained, with every detail Ivan gave.' } } } } },
  { type: 'function', function: { name: 'end_call', description: 'Gracefully hang up the call when the conversation is complete.', parameters: { type: 'object', required: ['reason'], properties: { reason: { type: 'string' }, message: { type: 'string' } } } } },
  { type: 'function', function: { name: 'language_detection', description: 'Switch the conversation language when the user speaks another supported language.', parameters: { type: 'object', required: ['reason', 'language'], properties: { reason: { type: 'string' }, language: { type: 'string', enum: ['ru', 'en'] } } } } },
  { type: 'function', function: { name: 'skip_turn', description: 'Stay silent when the user asks for a moment to think.', parameters: { type: 'object', required: ['reason'], properties: { reason: { type: 'string' } } } } },
];

const CASES = [
  { name: 'plain-ru', kind: 'plain', greeting: 'Привет, Иван, слушаю.', user: 'Привет! Как у тебя дела?' },
  { name: 'plain-en', kind: 'plain', greeting: 'Hi Ivan, I\'m listening.', user: 'Hi! How is it going?' },
  { name: 'tool-ru', kind: 'tool', greeting: 'Привет, Иван, слушаю.', user: 'Сколько у нас заказов на этой неделе?' },
  { name: 'tool-en', kind: 'tool', greeting: 'Hi Ivan, I\'m listening.', user: 'How many orders did we get this week?' },
];

function parseArgs(argv) {
  const args = { runs: 3, bot: 'shumabit', cliproxyConfig: null, model: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runs') args.runs = Number(argv[++i]);
    else if (a === '--bot') args.bot = argv[++i];
    else if (a === '--cliproxy-config') args.cliproxyConfig = argv[++i];
    else if (a === '--model') args.model = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!Number.isInteger(args.runs) || args.runs < 1 || args.runs > 20) throw new Error('--runs must be 1 to 20');
  args.cliproxyConfig = args.cliproxyConfig || `/etc/polygram/${args.bot}-claude-proxy.json`;
  return args;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};

async function measure(base, secret, callRef, testCase) {
  const body = {
    model: 'claude-haiku-5-5',
    stream: true,
    temperature: 0,
    messages: [
      { role: 'system', content: 'ElevenLabs agent prompt (replaced by the talk service).' },
      { role: 'assistant', content: testCase.greeting },
      { role: 'user', content: testCase.user },
    ],
    tools: TOOLS,
    elevenlabs_extra_body: { callRef },
  };
  const t0 = performance.now();
  const res = await fetch(`${base}/llm/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { error: `HTTP ${res.status}` };
  let first = null;
  let text = '';
  const tools = [];
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    pending += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = pending.indexOf('\n\n')) >= 0) {
      const event = pending.slice(0, cut);
      pending = pending.slice(cut + 2);
      const data = event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (!data || data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      const delta = json.choices?.[0]?.delta || {};
      if ((delta.content || delta.tool_calls) && first === null) first = performance.now() - t0;
      if (delta.content) text += delta.content;
      for (const call of delta.tool_calls || []) if (call.function?.name) tools.push(call.function.name);
    }
  }
  return { firstMs: first === null ? null : Math.round(first), totalMs: Math.round(performance.now() - t0), text, tools };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-llm-probe-'));
  const secretFile = path.join(dir, 'llm.secret');
  const secret = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 });
  const callId = crypto.randomBytes(16).toString('base64url');
  const prompt = JSON.parse(fs.readFileSync(path.join(ROOT, 'voice-call', 'agent.json'), 'utf8')).conversation_config.agent.prompt.prompt;
  const quiet = { log: () => {}, error: (line) => console.error(line) };
  const { server, shutdown } = createTalkServer({
    staticDir: path.join(ROOT, 'voice-call', 'web'),
    daemon: {
      validateCall: async () => ({ callId, chatLabel: 'Latency probe', callerName: 'Ivan', context: '', superseded: [] }),
      submitTask: async () => ({ taskId: 't1' }),
      taskStatus: async () => ({ state: 'pending' }),
      endCall: async () => ({ duplicate: false, posted: false }),
    },
    minter: { mint: async () => 'probe-conversation-token' },
    llm: { secretFile, cliproxyConfigFile: args.cliproxyConfig, prompt, model: args.model },
    logger: quiet,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const started = await fetch(`${base}/api/call/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initData: 'probe', startToken: 'probe' }),
    }).then((r) => r.json());
    if (!started.callRef) throw new Error(`call start failed: ${JSON.stringify(started)}`);
    const rows = [];
    for (const testCase of CASES) {
      const firsts = [];
      const totals = [];
      for (let run = 0; run < args.runs; run += 1) {
        const out = await measure(base, secret, started.callRef, testCase);
        if (out.error) { console.log(`${testCase.name} run ${run + 1}: ${out.error}`); continue; }
        if (out.firstMs !== null) firsts.push(out.firstMs);
        totals.push(out.totalMs);
        const said = out.text.replace(/\s+/g, ' ').trim().slice(0, 90);
        console.log(`${testCase.name.padEnd(8)} run ${run + 1}: first=${out.firstMs ?? '-'} ms total=${out.totalMs} ms`
          + ` tools=[${out.tools.join(',')}] said=${JSON.stringify(said)}`);
      }
      rows.push({ testCase, firsts, totals });
    }
    console.log('\ncase      p50 first  min    max    p50 total');
    for (const { testCase, firsts, totals } of rows) {
      const p50 = median(firsts);
      const flag = testCase.kind === 'plain' && p50 !== null && p50 > PLAIN_TARGET_MS ? `  over the ${PLAIN_TARGET_MS} ms target` : '';
      console.log(`${testCase.name.padEnd(9)} ${String(p50 ?? '-').padStart(6)} ms  ${String(Math.min(...firsts)).padStart(5)}  ${String(Math.max(...firsts)).padStart(5)}  ${String(median(totals) ?? '-').padStart(6)} ms${flag}`);
    }
  } finally {
    await shutdown(1_000);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().then(() => process.exit(0), (err) => { console.error(err.message); process.exit(1); });
}

module.exports = { parseArgs, CASES, TOOLS };
