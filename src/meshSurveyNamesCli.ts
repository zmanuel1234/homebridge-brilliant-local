#!/usr/bin/env node
// Names the survey stick's report, on the Pi, next to Homebridge's storage folder.
//   node dist/meshSurveyNamesCli.js [--names FILE]      then paste the stick's "mesh" lines, and press Ctrl-D
//   cat survey.txt | node dist/meshSurveyNamesCli.js
// The names file is made by: node dist/meshAddressMapCli.js --save
import { formatNamed, loadNames, parseSurvey } from './meshSurveyNames.js';

const DEFAULT_NAMES = '/var/lib/homebridge/brilliant-local/address-names.json';
const complain = (text: string): void => void process.stderr.write(`${text}\n`);

async function main(): Promise<void> {
  let path = DEFAULT_NAMES;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--names' && args[i + 1] !== undefined) path = args[++i] as string;
    else {
      complain(`unknown or incomplete option ${String(args[i])}\nusage: node dist/meshSurveyNamesCli.js [--names FILE]  (then paste the stick's lines, Ctrl-D)`);
      process.exit(2);
    }
  }
  let names;
  try {
    names = loadNames(path);
  } catch (err) {
    complain((err as Error).message);
    process.exit(1);
  }
  if (process.stdin.isTTY) process.stderr.write("Paste the stick's report lines (the ones that start with \"mesh\"), then press Enter and Ctrl-D.\n");
  const limit = 2_000_000;
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  try {
    for await (const chunk of process.stdin) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > limit) {
        cut = true;
        break;
      }
      chunks.push(buf);
    }
  } catch (err) {
    complain(`can't read the pasted text: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    process.exit(1);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (cut) complain('more than 2 MB was pasted: only the first part is used');
  const blocks = parseSurvey(text);
  if (blocks.length === 0) {
    complain('no report lines found: paste the lines that look like "<address>  avg -81 dBm  best -77 dBm  240 packets"');
    process.exit(1);
  }
  process.stdout.write(`${formatNamed(blocks, names)}\n`);
}

void main();
