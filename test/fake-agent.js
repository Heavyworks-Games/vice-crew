'use strict';
// A stand-in helper for tests. It reads the card prompt on stdin and follows commands in it:
//   WRITE <file> <text>   write text into a file of the working folder
//   APPEND <file> <text>  append a line
//   BLOCK <question>      finish with a question
//   CRASH                 exit 3 without a result
//   CRASH-ONCE <file>     crash if <file> does not exist yet in the folder, else carry on
//   SLEEP <ms>
//   READ <file>           put the file's text (or "not present in this checkout") in the summary
// It prints JSON lines: {"log": "..."} and finally {"final": {...}}.

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  const fs = require('fs');
  const path = require('path');
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const done = [];
  for (const line of input.split('\n')) {
    const m = line.match(/^(QUOTA-ONCE|ENVFAIL-ONCE|PLANJSON|WRITE|APPEND|BLOCK|CRASH-ONCE|CRASH|SLEEP|READ)\b ?(.*)$/);
    if (!m) continue;
    const [, cmd, rest] = m;
    if (cmd === 'ENVFAIL-ONCE') {
      // the first run dies like a restore without network; a marker file says it happened
      if (!fs.existsSync(rest)) {
        fs.writeFileSync(rest, 'x');
        process.stderr.write('error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n');
        process.exit(1);
      }
      continue;
    }
    if (cmd === 'READ') {
      // report a file's text, or that the checkout lacks it
      const f = path.join(process.cwd(), rest);
      done.push(fs.existsSync(f) ? `read ${rest}: ${fs.readFileSync(f, 'utf8').trim()}` : `not present in this checkout: ${rest}`);
      continue;
    }
    if (cmd === 'QUOTA-ONCE') {
      // the first helper to run this hits its plan limit (a marker file says it happened)
      if (!fs.existsSync(rest)) {
        fs.writeFileSync(rest, 'x');
        process.stderr.write("You've hit your usage limit. Try again later.\n");
        process.exit(1);
      }
      continue;
    }
    if (cmd === 'PLANJSON') {
      out({ final: { action: 'submit', summary: 'planned', question: '', ...JSON.parse(rest) } });
      return;
    }
    if (cmd === 'WRITE' || cmd === 'APPEND') {
      const sp = rest.indexOf(' ');
      const file = rest.slice(0, sp);
      const text = rest.slice(sp + 1);
      fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
      if (cmd === 'WRITE') fs.writeFileSync(file, `${text}\n`);
      else fs.appendFileSync(file, `${text}\n`);
      out({ log: `${cmd.toLowerCase()} ${file}` });
      done.push(file);
    } else if (cmd === 'BLOCK') {
      if (/The lead answered/.test(input)) continue;
      out({ final: { action: 'block', summary: '', question: rest } });
      return;
    } else if (cmd === 'CRASH') {
      process.stderr.write('boom\n');
      process.exit(3);
    } else if (cmd === 'CRASH-ONCE') {
      if (!/earlier attempt failed/.test(input)) {
        process.stderr.write('first attempt crashes\n');
        process.exit(3);
      }
    } else if (cmd === 'SLEEP') {
      await new Promise((r) => setTimeout(r, Number(rest)));
    }
  }
  out({ final: { action: 'submit', summary: `did: ${done.join(', ') || 'nothing'}`, question: '' } });
});
