import { describe, it, expect } from 'vitest';
import { flattenCCRequest, parseCliOutput } from './cli.js';
import { buildCCRequest } from './cc.js';

function req(partial: Partial<Parameters<typeof buildCCRequest>[0]>): ReturnType<typeof buildCCRequest> {
  return buildCCRequest({
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [],
    max_tokens: 4096,
    stream: true,
    ...partial,
  });
}

describe('flattenCCRequest', () => {
  it('renders system + user/model messages with role prefixes', () => {
    const prompt = flattenCCRequest(req({
      system: 'Translate to zh',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: '你好' }] },
      ],
    }));
    expect(prompt).toBe('SYSTEM INSTRUCTIONS:\nTranslate to zh\n\nUSER:\nhello\n\nMODEL:\n你好');
  });

  it('renders tool calls and tool results as labelled text', () => {
    const prompt = flattenCCRequest(req({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'time?' }] },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'get_time', input: '{"zone":"utc"}' }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'get_time', output: { type: 'text', value: '12:00' } }] },
      ],
    }));
    expect(prompt).toContain('MODEL:\nFUNCTION CALL get_time: {"zone":"utc"}');
    expect(prompt).toContain('TOOL:\nFUNCTION RESULT get_time: "12:00"');
  });

  it('degrades non-text parts to a placeholder', () => {
    const prompt = flattenCCRequest(req({
      messages: [{ role: 'user', content: [{ type: 'media', url: 'data:audio/mp3;base64,AAAA' }] }],
    }));
    expect(prompt).toBe('USER:\n[media content not available to the CLI harness]');
  });

  it('returns empty string for an empty request', () => {
    expect(flattenCCRequest(req({}))).toBe('');
  });
});

describe('parseCliOutput', () => {
  it('extracts finalText from a result line', () => {
    const out = [
      '{"type":"event","event":{"type":"run_start"}}',
      '{"type":"result","subtype":"success","result":{"finalText":"done","usage":{"inputTokens":10,"outputTokens":5}}}',
    ].join('\n');
    const r = parseCliOutput(out);
    expect(r.text).toBe('done');
    expect(r.usage?.inputTokens).toBe(10);
  });

  it('extracts finalText from a run_end event', () => {
    const out = '{"type":"event","event":{"type":"run_end","result":{"finalText":"ok","usage":{"inputTokens":1,"outputTokens":2}}}}';
    const r = parseCliOutput(out);
    expect(r.text).toBe('ok');
  });

  it('handles finalText flattened on the result object', () => {
    const out = '{"type":"result","finalText":"flat","usage":{"inputTokens":3}}';
    expect(parseCliOutput(out).text).toBe('flat');
  });

  it('throws the embedded error when no result text', () => {
    const out = '{"type":"result","subtype":"error","error":"quota exceeded"}';
    expect(() => parseCliOutput(out)).toThrow('quota exceeded');
  });

  it('returns empty text for unrelated noise', () => {
    const r = parseCliOutput('garbage\n{"type":"event","event":{"type":"turn_end"}}');
    expect(r.text).toBe('');
  });
});
