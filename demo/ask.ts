import { ask, askPlayground, controlFakeA, newKey, resetFakeA } from './client.ts';

/** Asks once, switches the first model off, and asks again. Fails if the second model does not take over. */
const key = await newKey();
const question = 'Classify: my order is late';

async function expect(model: string, fallback: boolean) {
  const reply = await ask(key, question);
  console.log(`${reply.status}, answered by ${reply.model}${reply.fallback ? ' (took over)' : ''}: ${reply.answer}`);
  if (reply.status !== 200 || reply.model !== model || reply.fallback !== fallback) {
    throw new Error(`Expected an answer from ${model}`);
  }
}

await resetFakeA();
await expect('fake-a', false);
const reason = await askPlayground('Compare A and B');
if (reason !== 'score=2: reasoning') throw new Error(`The playground gave the wrong reason: ${reason}`);
console.log('The playground on http://127.0.0.1:3002 works too');
console.log('Switching fake-a off');
await controlFakeA({ down: true });
try {
  await expect('fake-b', true);
} finally {
  await resetFakeA();
}
