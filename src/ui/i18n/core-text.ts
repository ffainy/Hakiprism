import { t, type TFunction, type TranslationKey } from './index';

/**
 * Core engine (`src/core/*`) returns a handful of user-facing fixed strings.
 * We keep those strings stable for the host/MCP contract and map them to
 * localized text only when rendering in the UI.
 */
const EXACT_CORE_TEXT: Record<string, TranslationKey> = {
  'Transcript not yet written for this conversation': 'core.reason.transcriptNotYetWritten',
  'Transcript removed from host; historical summary statistics are retained': 'core.reason.transcriptRemovedRetained',
  'Empty gen_metadata blob': 'core.reason.emptyBlob',
  'Invalid protobuf wire framing': 'core.reason.invalidWire',
  'No chat_model payload in gen_metadata': 'core.reason.noChatModel',
  'Unable to decode chat_model fields': 'core.reason.decodeChatModel',
  'Latest gen_metadata appears trimmed (no full system prompt or tool schema)': 'core.reason.trimmed',
  'Conversation database file not found': 'core.reason.convDbNotFound',
  'gen_metadata table missing': 'core.reason.genMetadataTableMissing',
  'No gen_metadata rows recorded yet': 'core.reason.noGenRows',
  'Window not returned by host': 'core.reason.windowNotReturned',
  'Antigravity retains the full system prompt & tool schemas only on the latest gen_metadata record; historical turns are trimmed by the host.':
    'core.note.retention',
  'Context Compacted': 'core.milestone.compacted',
  'Subagent / Swarm': 'core.milestone.subagentSwarm',
  Error: 'core.text.error',
  'Assistant Reply': 'core.text.assistantReply',
  System: 'core.text.system',
  'System Message': 'core.text.systemMessage',
  '(empty user message)': 'core.text.emptyUserMessage',
  'Context Compaction Checkpoint': 'core.text.compactionCheckpoint',
  'Built-in Tools': 'core.text.builtinTools',
  unknown: 'core.text.unknown',
  CHECKPOINT: 'core.badge.checkpoint',
  ERROR: 'core.badge.error',
  'Global Rules (user_global)': 'core.rule.globalRules',
  'Hook: SessionStart (Hakimem)': 'core.injection.hookSessionStart',
  'Hook: PreInvocation (Hakimem)': 'core.injection.hookPreInvocation',
  'Hakimem Reflection': 'core.injection.hakimemReflection',
  'Settings Change': 'core.injection.settingsChange',
  'Browser Host Facts': 'core.injection.browserHostFacts',
  'Background Task Result': 'core.injection.backgroundTaskResult',
  'System Injection': 'core.injection.systemInjection',
};

export function localizeCoreText(text: string | null | undefined, translator: TFunction = t): string {
  if (!text) return '';
  const exactKey = EXACT_CORE_TEXT[text];
  if (exactKey) return translator(exactKey);

  let match = /^(.*) exit (-?\d+)$/.exec(text);
  if (match) {
    return translator('core.milestone.toolExit', { tool: match[1], code: match[2] });
  }

  match = /^(.*) \(exit (-?\d+)\)$/.exec(text);
  if (match) {
    return translator('core.text.toolExit', { tool: match[1], code: match[2] });
  }

  match = /^Turn (\d+)$/.exec(text);
  if (match) {
    return translator('core.badge.turn', { turn: match[1] });
  }

  match = /^Skill: (.+)$/.exec(text);
  if (match) {
    return translator('core.badge.skill', { name: match[1] });
  }

  match = /^Loaded Skill (.+)$/.exec(text);
  if (match) {
    return translator('core.text.loadedSkill', { name: match[1] });
  }

  match = /^Assistant · (.+)$/.exec(text);
  if (match) {
    return translator('core.text.assistantTools', { tools: match[1] });
  }

  match = /^Tool Output #(\d+)$/.exec(text);
  if (match) {
    return translator('core.text.toolOutput', { step: match[1] });
  }

  match = /^Failed to read conversation DB: ([\s\S]+)$/.exec(text);
  if (match) {
    return translator('core.reason.failedReadDb', { error: match[1] });
  }

  return text;
}

