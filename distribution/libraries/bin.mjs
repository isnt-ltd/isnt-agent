#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { developerCommand, developerCommands, generate } from './dist/index.js';

const [command, ...args] = process.argv.slice(2);
try {
  if (developerCommands.includes(command)) {
    const report = await developerCommand([command, ...args], process.env, false);
    console.log(JSON.stringify(report, null, args.includes('--json') ? 0 : 2));
    if (!report.ok) process.exitCode = 1;
  } else if (command === 'config') {
    const { values } = parseArgs({
      args,
      options: {
        out: { type: 'string' },
        name: { type: 'string', default: 'my-agent' },
        chat: { type: 'boolean', default: true },
        review: { type: 'boolean', default: true },
        tools: { type: 'boolean', default: true },
      },
      allowNegative: true,
    });
    if (!values.out) throw new Error('config requires --out <new-directory>');
    console.log(await generate(values.out, values));
  } else {
    console.log(
      'isnt-agent doctor | validate | run | inspect | batch\nisnt-agent config --out <new-directory> [--name my-agent] [--no-chat] [--no-review] [--no-tools]',
    );
    if (command && !['-h', '--help'].includes(command)) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
