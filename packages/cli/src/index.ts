#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { generate, generateSource } from './generate.js';
import { developerCommand, developerCommands } from './developer.js';
try {
  const command = developerCommands.find((name) => name === process.argv[2]);
  if (command) {
    const report = await developerCommand(process.argv.slice(2));
    console.log(JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2));
    if (!report.ok) process.exitCode = 1;
  } else {
    const { values } = parseArgs({
      options: {
        name: { type: 'string', default: 'my-agent' },
        out: { type: 'string' },
        chat: { type: 'string', default: 'true' },
        review: { type: 'string', default: 'true' },
        tools: { type: 'string', default: 'true' },
        source: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help)
      console.log(
        'npm run generate -- --out ./my-config --name my-agent --chat true --review false --tools true\nGenerates a manifest + environment configuration bundle, without copying source.\n\nnpm run generate -- --source --out ./my-agent --name my-agent\nExports a runnable local source scaffold of the current Git checkout.\n\nnpm run agent -- doctor | validate | run | inspect | batch\nUse a command with --help for its local developer workflow.',
      );
    else {
      if (!values.out) throw new Error('--out is required (a new directory)');
      if (![values.chat, values.review, values.tools].every((v) => v === 'true' || v === 'false'))
        throw new Error('--chat, --review and --tools must be true or false');
      const options = {
        name: values.name,
        chat: values.chat === 'true',
        review: values.review === 'true',
        tools: values.tools === 'true',
      };
      console.log(
        await (values.source ? generateSource(values.out, options) : generate(values.out, options)),
      );
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Generation failed');
  process.exitCode = 1;
}
