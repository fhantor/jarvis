// "Skip Allow prompts": ordinary ASK steps can run, while Tier 3 mutations still force the Allow / Don't allow question;
// BLOCK steps refuse and never ask. Off, every ASK question is shown. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTools } from '../tools.mjs';

const noop = async () => {};
const base = { allowActions: () => true, ui: () => {}, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };

// run_command with `rm -f` is a forced Tier 3 ASK (it deletes).
function runCommandWith({ skipAllow, answer }) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'skipallow-'));
  const file = path.join(workdir, 'x.txt');
  fs.writeFileSync(file, 'hi');
  const asked = [];
  const ask = async (opts) => { asked.push(opts.placeholder); return answer; };
  const { tools } = createTools({ ...base, ask, workdir, skipAllow: skipAllow ? () => true : () => false });
  const run = tools.find((t) => t.name === 'run_command');
  return { run, file, asked, workdir };
}
const destructive = process.platform === 'win32' ? 'del /q x.txt' : 'rm -f x.txt';

// 1. Skip on never bypasses a Tier 3 file mutation: rm must still ask, and a no stops it.
{
  const { run, file, asked, workdir } = runCommandWith({ skipAllow: true, answer: null });
  await assert.rejects(run.execute({ command: destructive }, undefined), /said no/, 'skipAllow on cannot bypass a destructive file mutation');
  assert.equal(asked.length, 1, 'skipAllow on: the forced question appears');
  assert.equal(fs.existsSync(file), true, 'skipAllow on: a no keeps the file');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 1b. A forced Tier 3 question still runs when the user explicitly says yes.
{
  const { run, file, asked, workdir } = runCommandWith({ skipAllow: true, answer: 'yes' });
  const out = await run.execute({ command: destructive }, undefined);
  assert.equal(asked.length, 1, 'skipAllow on: one forced question');
  assert.equal(fs.existsSync(file), false, 'an explicit yes runs the command');
  assert.equal(typeof out, 'string');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 2. Skip off: the Allow question is asked, and a "no" stops the command.
{
  const { run, file, asked, workdir } = runCommandWith({ skipAllow: false, answer: null });
  await assert.rejects(run.execute({ command: destructive }, undefined), /said no/, 'skipAllow off: a no refuses');
  assert.equal(asked.length, 1, 'skipAllow off: ask is called once');
  assert.equal(fs.existsSync(file), true, 'skipAllow off: the command did not run');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 3. Skip on does not unblock: a BLOCK verdict still refuses, and never asks.
{
  const { run, asked, workdir } = runCommandWith({ skipAllow: true, answer: 'yes' });
  await assert.rejects(run.execute({ command: 'sudo rm -rf /' }, undefined), /Blocked for safety/, 'BLOCK stays blocked');
  assert.deepEqual(asked, [], 'BLOCK never asks, even with skip on');
  fs.rmSync(workdir, { recursive: true, force: true });
}

console.log('skipallow: ok');

// The working folder (~/Jarvis for the chat): commands run there, and the tool says so instead of "home folder".
{
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdir-'));
  const { tools } = createTools({ ...base, ask: async () => null, workdir });
  const run = tools.find((t) => t.name === 'run_command');
  assert.ok(run.description.includes(`its working folder (${workdir})`), 'run_command names its folder');
  assert.ok(!run.description.includes("the user's home folder"));
  const out = await run.execute({ command: process.platform === 'win32' ? 'cd' : 'pwd' }, undefined);
  assert.ok(String(out).includes(fs.realpathSync(workdir)) || String(out).includes(workdir), 'and runs there');
  fs.rmSync(workdir, { recursive: true, force: true });
  console.log('workdir tests: passed');
}
