import { Tool, ToolMeta } from "../types";
import * as constants from '../constants';

export default class EndChatTool extends Tool {
  public stop: boolean = true;

  public meta: ToolMeta = {
    type: 'function',
    group: 'control',
    function: {
      name: 'end_chat',
      description: 'Call this tool ONLY when ready to give the final, definitive answer to the user.',
      parameters: {
        type: 'object',
        properties: {
          answer: {
            type: 'string',
            description: 'Optional final answer, used when the assistant message has no text.',
          },
        },
        required: [],
      }
    },
  }

  async call(args?: any) {
    throw new Error('end_chat tool should never be called');
    return {};
  }
}
