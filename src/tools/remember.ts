import { Tool, ToolMeta } from '../types';
import { saveMemory } from '../memory';
import { Agent } from '../agent';
import logger from '../logger.js';

export default class RememberTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'memory',
    function: {
      name: 'remember',
      description: 'Save a short note to this agent\'s long-term memory. Memories are auto-injected into future chats.',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: 'Short note worth remembering (one fact, preference, or summary)',
          },
        },
        required: ['content'],
      }
    },
  }

  public async call(args: { content?: string }, agent?: Agent): Promise<{ [key: string]: any }> {
    logger.debug('[RememberTool.call]', Object.keys(args || {}));

    // memories are per-agent: use the calling agent, or the orchestrator when
    // the tool is invoked outside of an agent (e.g. `marvin tools remember ...`)
    const agentId = agent?.id || this.engine.config.settings.name;

    if (args?.content === undefined || args.content.trim() === '') {
      return { error: 'memory: no content provided for remember' };
    }
    return saveMemory(this.engine, agentId, args.content);
  }
}
