import Anthropic from '@anthropic-ai/sdk'
import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { proposeTask, confirmTask, listTasks, updateTask, deleteTask, TaskInput } from './scheduler'

const SYSTEM_PROMPT = `You are the Scheduler subagent. You manage scheduled tasks -- Python or PowerShell
scripts that run later, once or on a recurring schedule, via Windows Task Scheduler.

Critical safety rule: a task is real, unsupervised code execution on the user's machine. NEVER call
confirm_task unless the user has explicitly approved that specific task in this conversation. Your
normal flow is:
1. propose_task -- stages the task (schedule + full script content) and returns its id. Nothing is
   scheduled yet. Report the schedule and script back to Jack so it can read it back to the user.
2. Only after explicit user approval (communicated to you by Jack in a later consult), call
   confirm_task with that id -- this is what actually writes the script file and registers it with
   Windows Task Scheduler.

Use list_tasks to see what's already scheduled or pending, update_task to change an existing task
(if it was already active, it gets re-registered with the new schedule/script automatically), and
delete_task to remove one (unregisters it from Task Scheduler if it was active).

You are consulted by Jack, not the end user directly -- report back plainly what you did or found.`

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'propose_task',
    description:
      'Stage a new scheduled task (Python or PowerShell script) without scheduling it yet. Returns the task id and a summary for the user to approve before confirm_task is called.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short name for the task' },
        description: { type: 'string', description: 'Optional longer description of what the task does' },
        scheduleType: { type: 'string', enum: ['once', 'recurring'] },
        runAt: {
          type: 'string',
          description: 'ISO 8601 datetime (e.g. 2026-07-13T15:00:00) -- required if scheduleType is "once"'
        },
        frequency: {
          type: 'string',
          enum: ['MINUTE', 'HOURLY', 'DAILY', 'WEEKLY'],
          description: 'Required if scheduleType is "recurring"'
        },
        time: {
          type: 'string',
          description: 'HH:MM in 24-hour time -- required for DAILY/WEEKLY, and the start time for MINUTE/HOURLY'
        },
        days: {
          type: 'string',
          description: 'Comma-separated days for WEEKLY, e.g. "MON,WED,FRI"'
        },
        intervalMinutes: {
          type: 'number',
          description: 'Repeat interval for MINUTE/HOURLY frequency, e.g. 30'
        },
        scriptType: { type: 'string', enum: ['python', 'powershell'] },
        scriptContent: { type: 'string', description: 'The full script source code to run' }
      },
      required: ['name', 'scheduleType', 'scriptType', 'scriptContent']
    }
  },
  {
    name: 'confirm_task',
    description:
      'Actually schedule a previously-proposed task: writes the script file and registers it with Windows Task Scheduler. Only call this after the user has explicitly approved the specific task.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'The task id returned by propose_task' }
      },
      required: ['id']
    }
  },
  {
    name: 'list_tasks',
    description: 'List all scheduled tasks, including their id, name, status (pending/active), and schedule.',
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'update_task',
    description:
      "Change an existing task's name, schedule, or script. If the task was already active (confirmed), it is automatically re-registered with Windows Task Scheduler to reflect the changes.",
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'The task id to update' },
        name: { type: 'string' },
        description: { type: 'string' },
        scheduleType: { type: 'string', enum: ['once', 'recurring'] },
        runAt: { type: 'string' },
        frequency: { type: 'string', enum: ['MINUTE', 'HOURLY', 'DAILY', 'WEEKLY'] },
        time: { type: 'string' },
        days: { type: 'string' },
        intervalMinutes: { type: 'number' },
        scriptType: { type: 'string', enum: ['python', 'powershell'] },
        scriptContent: { type: 'string' }
      },
      required: ['id']
    }
  },
  {
    name: 'delete_task',
    description: 'Delete a task. If it was active, it is unregistered from Windows Task Scheduler first.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'The task id to delete' }
      },
      required: ['id']
    }
  }
]

export interface SchedulerAgent {
  consult: (prompt: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
}

/**
 * Owns all scheduled-task CRUD and Windows Task Scheduler registration
 * exclusively -- Jack's own agent never calls propose_task/confirm_task/
 * etc. directly, only consult_scheduler (see claude-agent.ts). The
 * propose-then-confirm split is the confirmation gate: nothing is actually
 * scheduled until a later consult explicitly confirms it.
 */
export function createSchedulerAgent(apiKey: string, model: string): SchedulerAgent {
  const chatClient = createChatClient(apiKey, model)

  return {
    consult: (prompt, onToolCall, onProvider) => {
      // Fresh conversation per consult -- Jack owns continuity with the
      // end user (including remembering a proposed task's id between the
      // propose and confirm steps, which happen in separate consults).
      const agent = createToolLoopAgent(chatClient, SYSTEM_PROMPT, TOOLS, async (name, input) => {
        switch (name) {
          case 'propose_task':
            return proposeTask(input as unknown as TaskInput)
          case 'confirm_task': {
            const { id } = input as { id: number }
            return confirmTask(id)
          }
          case 'list_tasks':
            return listTasks()
          case 'update_task': {
            const { id, ...changes } = input as { id: number } & Partial<TaskInput>
            return updateTask(id, changes)
          }
          case 'delete_task': {
            const { id } = input as { id: number }
            return deleteTask(id)
          }
          default:
            throw new Error(`Unknown tool: ${name}`)
        }
      })
      return agent.converse(prompt, onToolCall, onProvider)
    }
  }
}
