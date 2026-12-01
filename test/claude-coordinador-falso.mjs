#!/usr/bin/env node
// Fake `claude -p` for the coordinator tests: prints a fixed stream-json reply and spends nothing.
// It logs its arguments and environment to $FAKE_COORD_LOG (one JSON line per call) and answers by keywords in the message.
import fs from 'node:fs';

const args = process.argv.slice(2);
const prompt = args.at(-1) || '';
const question = prompt.split('[Mensaje nuevo]\n').pop();
if (process.env.FAKE_COORD_LOG)
  fs.appendFileSync(process.env.FAKE_COORD_LOG, `${JSON.stringify({ args: args.slice(0, -1), prompt, config: process.env.CLAUDE_CONFIG_DIR || '', key: process.env.ANTHROPIC_API_KEY || '' })}\n`);

const block = o => `\`\`\`accion\n${JSON.stringify(o)}\n\`\`\``;
let reply = `Respuesta a: ${question.slice(0, 60)}`;
if (/crea la sala/i.test(question)) reply = `Propongo esto.\n${block({ tipo: 'sala', nombre: 'Sala de prueba', clave: 'QA-1' })}`;
if (/lanza un robot/i.test(question)) reply = `Va.\n${block({ tipo: 'encargo', titulo: 'Prueba', texto: 'Responde solo: ok', nombre: 'hijo-coord' })}`;
// Asks for the expensive choices on its own unless the message names them (the office drops them when it did not).
if (/lanza un robot caro/i.test(question)) reply = `Va.\n${block({ tipo: 'encargo', titulo: 'Caro', texto: 'Responde solo: ok', nombre: 'hijo-caro', modelo: 'fable', esfuerzo: 'max' })}`;
if (/lanza un robot con fable/i.test(question)) reply = `Va.\n${block({ tipo: 'encargo', titulo: 'Fable', texto: 'Responde solo: ok', nombre: 'hijo-fable', modelo: 'fable', esfuerzo: 'max' })}`;
if (/dormir al coordinador/i.test(question)) reply = `Ok.\n${block({ tipo: 'dormir', robot: 'coordinador', manual: true })}`;
if (/baja a ghost/i.test(question)) reply = `Ok.\n${block({ tipo: 'baja', robot: 'ghost' })}`;
// Building coordinator: the order names its office (the last word of the sentence, or a missing/unknown one on purpose).
const target = (question.match(/\ben (\w+)/i) || [])[1] || '';
if (/crea una sala/i.test(question)) reply = `Va.\n${block({ tipo: 'sala', oficina: target || undefined, nombre: 'Sala del edificio', clave: 'QA-9' })}`;
if (/duerme a (\w+)/i.test(question)) reply = `Va.\n${block({ tipo: 'dormir', oficina: target || undefined, robot: question.match(/duerme a (\w+)/i)[1], manual: true })}`;
if (/pregunta al coordinador/i.test(question)) reply = `Va.\n${block({ tipo: 'preguntar', oficina: target, texto: '¿cómo vas con QA-142?' })}`;
if (/falla/i.test(question)) {
  process.stderr.write('boom\n');
  process.exit(1);
}
setTimeout(() => {
  const out = o => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init' });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(0, 5) } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: reply, usage: { input_tokens: 700, output_tokens: 40, cache_read_input_tokens: 0 }, total_cost_usd: 0.0002 });
}, 250);
