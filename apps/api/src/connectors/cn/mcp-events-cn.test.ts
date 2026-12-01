import { describe, expect, test } from 'bun:test';
import {
  genericEventFor,
  isListTool,
  planCheck,
  type ToolAction,
} from '../../projects/trigger-events/mcp-events';
import { normalizeMcp } from '../normalize';
import { DINGTALK_TOOLS } from './dingtalk';
import { FEISHU_TOOLS } from './feishu';
import type { CnTool } from './tool';
import { WECOM_TOOLS } from './wecom';
import { YUQUE_TOOLS } from './yuque';

const NOW = Date.parse('2026-11-15T12:00:00Z');

function toToolAction(tool: CnTool): ToolAction {
  const [normalized] = normalizeMcp([
    {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
    },
  ]);
  return {
    path: normalized!.path,
    name: normalized!.name,
    description: normalized!.description,
    inputSchema: normalized!.inputSchema,
    outputSchema: normalized!.outputSchema,
    risk: normalized!.risk,
    bindingKind: normalized!.binding.kind,
  };
}

describe('P2-T6: CN suite list tools integrate natively with mcp-events polling', () => {
  const listTools: Array<{ app: string; tool: CnTool }> = [
    { app: 'feishu', tool: FEISHU_TOOLS.find((t) => t.name === 'bitable_list_records')! },
    { app: 'feishu', tool: FEISHU_TOOLS.find((t) => t.name === 'im_list_messages')! },
    { app: 'wecom', tool: WECOM_TOOLS.find((t) => t.name === 'approval_list_sp_nos')! },
    { app: 'dingtalk', tool: DINGTALK_TOOLS.find((t) => t.name === 'todo_list_tasks')! },
    { app: 'yuque', tool: YUQUE_TOOLS.find((t) => t.name === 'docs_list')! },
  ];

  test('isListTool recognizes all 5 CN list tools and builds new_item.<tool> events', () => {
    for (const { app, tool } of listTools) {
      expect(tool).toBeDefined();
      const action = toToolAction(tool);
      expect(action.risk).toBe('read');
      expect(isListTool(action)).toBe(true);

      const def = genericEventFor(action, app);
      expect(def.type).toBe(`new_item.${tool.name}`);
      expect(def.delivery).toBe('poll');
      expect(def.tool).toBe(tool.name);
    }
  });

  test('genericEventFor + planCheck fires new records once and dedupes repeats across all 5 tools', () => {
    for (const { app, tool } of listTools) {
      const def = genericEventFor(toToolAction(tool), app);
      const output = {
        items: [
          { id: `${tool.name}-1`, created_at: new Date(NOW - 5_000).toISOString(), title: 'First' },
          { id: `${tool.name}-2`, updated_at: new Date(NOW - 2_000).toISOString(), title: 'Second' },
        ],
      };

      const extracted = def.items(output);
      expect(extracted).not.toBeNull();
      expect(extracted!.map((item) => item.key)).toEqual([`${tool.name}-1`, `${tool.name}-2`]);

      const firstRun = planCheck({
        items: extracted!,
        seen: [],
        primed: true,
        floor: NOW - 60_000,
        now: NOW,
        firesThisHour: 0,
      });
      expect(firstRun.fire.map((i) => i.key)).toEqual([`${tool.name}-1`, `${tool.name}-2`]);

      const secondRun = planCheck({
        items: extracted!,
        seen: firstRun.nextSeen,
        primed: true,
        floor: NOW - 60_000,
        now: NOW + 30_000,
        firesThisHour: 2,
      });
      expect(secondRun.fire).toEqual([]);
    }
  });
});
