import { checkStock } from './agent.ts';
import { explainStock } from './explain.ts';

const count = '12';
let recommendation = '';
for await (const event of checkStock({
  turnId: 'stock-demo',
  messages: [{ role: 'user', content: count, dataClass: 'synthetic' }],
})) {
  if (event.type === 'route') console.log(`Using ${event.model}`);
  if (event.type === 'text-delta') recommendation += event.text;
  if (event.type === 'completed') console.log(recommendation);
  if (event.type === 'failed') throw new Error(event.code);
}

if (process.argv[2] === '--explain') {
  for await (const event of explainStock(count, recommendation, process.argv[3], process.argv[4])) {
    if (event.type === 'text-delta') process.stdout.write(event.text);
    if (event.type === 'completed') console.log();
    if (event.type === 'failed') throw new Error(event.code);
  }
}
