/**
 * CommandCode upstream layer — request envelope, NDJSON event parsing,
 * and event accumulation. Same wire format as cmd-proxy uses against
 * POST https://api.commandcode.ai/alpha/generate (works on the Go plan;
 * /alpha/generate rejects stream:false, so we always stream upstream and
 * buffer when the client wants a single response).
 */

// ── Request types ────────────────────────────────────────────────────────────

// Vercel AI SDK ModelMessage[] content parts as accepted by /alpha/generate
export interface CCPart {
  type: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: string;
  output?: unknown;
  url?: string;
}

export interface CCMessage {
  role: string;
  content: CCPart[];
}

export interface CCRequest {
  config: Record<string, unknown>;
  memory: string;
  taste: null;
  skills: null;
  permissionMode: string;
  params: {
    model: string;
    system?: string;
    messages: CCMessage[];
    tools?: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
    max_tokens: number;
    stream: boolean;
  };
}

/** Static config envelope required by /alpha/generate. */
export function buildStaticConfig(): Record<string, unknown> {
  return {
    workingDir: '',
    date: new Date().toISOString().slice(0, 10),
    environment: 'linux',
    structure: [],
    isGitRepo: false,
    currentBranch: '',
    mainBranch: 'main',
    gitStatus: '',
    recentCommits: [],
  };
}

export function buildCCRequest(params: CCRequest['params']): CCRequest {
  return {
    config: buildStaticConfig(),
    memory: '',
    taste: null,
    skills: null,
    permissionMode: 'standard',
    params,
  };
}

// ── NDJSON event types ───────────────────────────────────────────────────────

export interface CCUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

interface CCEndEvent {
  type:
    | 'finish-step'
    | 'finish'
    | 'text-end'
    | 'tool-input-end'
    | 'tool-call'
    | 'start'
    | 'start-step'
    | 'text-start'
    | 'reasoning-start'
    | 'reasoning-end'
    | 'provider-metadata';
  finishReason?: string;
  usage?: CCUsage;
  totalUsage?: CCUsage;
  providerMetadata?: {
    gateway?: {
      cost?: string;
      marketCost?: string;
      inferenceCost?: string;
      inputInferenceCost?: string;
      outputInferenceCost?: string;
    };
  };
}

interface CCTextDeltaEvent {
  type: 'text-delta' | 'reasoning-delta';
  id?: string;
  text: string;
}

interface CCErrorEvent {
  type: 'error';
  error: { message: string; code?: string };
}

interface CCToolInputStartEvent {
  type: 'tool-input-start';
  id: string;
  toolName: string;
}

interface CCToolInputDeltaEvent {
  type: 'tool-input-delta';
  id: string;
  delta: string;
}

export type CCEvent =
  | CCEndEvent
  | CCTextDeltaEvent
  | CCErrorEvent
  | CCToolInputStartEvent
  | CCToolInputDeltaEvent;

// ── Event parsing / accumulation ─────────────────────────────────────────────

export interface ParsedEvents {
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  error: string | null;
  finishReason: string | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
  } | null;
  cost: number | null;
}

/** Parse a single NDJSON line into a CCEvent, or null if not parseable. */
export function parseEvent(line: string): CCEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as CCEvent;
  } catch {
    return null;
  }
}

/** Accumulate NDJSON events into a single logical completion. */
export function accumulateEvents(events: CCEvent[]): ParsedEvents {
  const result: ParsedEvents = {
    text: '',
    reasoning: '',
    toolCalls: [],
    error: null,
    finishReason: null,
    usage: null,
    cost: null,
  };

  let currentTool: {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  } | null = null;

  for (const evt of events) {
    switch (evt.type) {
      case 'error':
        result.error = evt.error?.message ?? JSON.stringify(evt.error);
        break;
      case 'text-delta':
        result.text += evt.text ?? '';
        break;
      case 'reasoning-delta':
        result.reasoning += evt.text ?? '';
        break;
      case 'tool-input-start':
        currentTool = {
          id: evt.id,
          type: 'function',
          function: { name: evt.toolName, arguments: '' },
        };
        result.toolCalls.push(currentTool);
        break;
      case 'tool-input-delta':
        if (evt.delta && currentTool) {
          currentTool.function.arguments += evt.delta;
        }
        break;
      case 'tool-input-end':
      case 'tool-call':
        currentTool = null;
        break;
      case 'finish-step':
        if (evt.finishReason) result.finishReason = evt.finishReason;
        if (evt.usage) {
          result.usage = {
            promptTokens: evt.usage.inputTokens ?? 0,
            completionTokens: evt.usage.outputTokens ?? 0,
            totalTokens: evt.usage.totalTokens ?? 0,
            cachedTokens: evt.usage.cachedInputTokens ?? 0,
          };
        }
        if (evt.providerMetadata?.gateway?.cost) {
          result.cost = parseFloat(evt.providerMetadata.gateway.cost);
        }
        break;
      case 'finish':
        // 'finish' event carries totalUsage (cumulative across all steps)
        if (evt.totalUsage) {
          result.usage = {
            promptTokens: evt.totalUsage.inputTokens ?? 0,
            completionTokens: evt.totalUsage.outputTokens ?? 0,
            totalTokens: evt.totalUsage.totalTokens ?? 0,
            cachedTokens: evt.totalUsage.cachedInputTokens ?? 0,
          };
        }
        if (evt.finishReason) result.finishReason = evt.finishReason;
        break;
      case 'provider-metadata':
        if (evt.providerMetadata?.gateway?.cost) {
          result.cost = parseFloat(evt.providerMetadata.gateway.cost);
        }
        break;
    }
  }

  return result;
}
