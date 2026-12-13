import { describe, it, expect } from 'vitest';
import { parseEvent, accumulateEvents, buildCCRequest } from './cc.js';

describe('parseEvent', () => {
  it('parses a valid JSON line', () => {
    const evt = parseEvent('{"type":"text-delta","text":"hello"}');
    expect(evt).toEqual({ type: 'text-delta', text: 'hello' });
  });

  it('returns null for empty lines', () => {
    expect(parseEvent('')).toBeNull();
    expect(parseEvent('   ')).toBeNull();
  });

  it('returns null for invalid JSON', () => {
    expect(parseEvent('not json')).toBeNull();
    expect(parseEvent('{broken')).toBeNull();
  });
});

describe('buildCCRequest', () => {
  it('sets required envelope fields', () => {
    const cc = buildCCRequest({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      max_tokens: 100,
      stream: true,
    });
    expect(cc.memory).toBe('');
    expect(cc.taste).toBeNull();
    expect(cc.skills).toBeNull();
    expect(cc.permissionMode).toBe('standard');
    expect(cc.config.date).toBeDefined();
    expect(cc.params.model).toBe('m');
  });
});

describe('accumulateEvents', () => {
  it('accumulates text-delta events', () => {
    const events = [
      { type: 'text-delta', text: 'Hello' },
      { type: 'text-delta', text: ' world' },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.text).toBe('Hello world');
    expect(result.error).toBeNull();
    expect(result.toolCalls).toHaveLength(0);
  });

  it('accumulates reasoning-delta events', () => {
    const events = [
      { type: 'reasoning-delta', text: 'Thinking' },
      { type: 'reasoning-delta', text: '...' },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.reasoning).toBe('Thinking...');
  });

  it('captures error events', () => {
    const events = [
      { type: 'error', error: { message: 'Something went wrong' } },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.error).toBe('Something went wrong');
  });

  it('accumulates tool call events', () => {
    const events = [
      { type: 'tool-input-start', id: 'call_1', toolName: 'get_time' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{"zone":"' },
      { type: 'tool-input-delta', id: 'call_1', delta: 'utc"}' },
      { type: 'tool-input-end' },
    ] as never;
    const result = accumulateEvents(events);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].id).toBe('call_1');
    expect(result.toolCalls[0].function.name).toBe('get_time');
    expect(result.toolCalls[0].function.arguments).toBe('{"zone":"utc"}');
  });

  it('handles multiple tool calls', () => {
    const events = [
      { type: 'tool-input-start', id: 'call_1', toolName: 'fn1' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{}' },
      { type: 'tool-input-end' },
      { type: 'tool-input-start', id: 'call_2', toolName: 'fn2' },
      { type: 'tool-input-delta', id: 'call_2', delta: '{"x":1}' },
      { type: 'tool-input-end' },
    ] as never;
    const result = accumulateEvents(events);

    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0].function.name).toBe('fn1');
    expect(result.toolCalls[1].function.name).toBe('fn2');
    expect(result.toolCalls[1].function.arguments).toBe('{"x":1}');
  });

  it('captures finish reason from finish-step', () => {
    const events = [
      { type: 'text-delta', text: 'Hi' },
      { type: 'finish-step', finishReason: 'stop' },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.finishReason).toBe('stop');
  });

  it('captures usage from finish-step', () => {
    const events = [
      { type: 'finish-step', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 30 } },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedTokens: 30 });
  });

  it('captures usage from finish event (totalUsage)', () => {
    const events = [
      { type: 'finish', totalUsage: { inputTokens: 200, outputTokens: 80, totalTokens: 280, cachedInputTokens: 0 } },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.usage).toEqual({ promptTokens: 200, completionTokens: 80, totalTokens: 280, cachedTokens: 0 });
  });

  it('captures cost from finish-step providerMetadata', () => {
    const events = [
      { type: 'finish-step', providerMetadata: { gateway: { cost: '0.000734' } } },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.cost).toBeCloseTo(0.000734, 6);
  });

  it('captures cost from provider-metadata event', () => {
    const events = [
      { type: 'provider-metadata', providerMetadata: { gateway: { cost: '0.000123' } } },
    ] as never;
    const result = accumulateEvents(events);
    expect(result.cost).toBeCloseTo(0.000123, 6);
  });

  it('returns empty results for no events', () => {
    const result = accumulateEvents([]);
    expect(result.text).toBe('');
    expect(result.toolCalls).toHaveLength(0);
    expect(result.error).toBeNull();
    expect(result.usage).toBeNull();
    expect(result.cost).toBeNull();
  });
});
