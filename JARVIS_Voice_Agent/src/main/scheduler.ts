import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { loadSchedulerConfig } from './config'

const execFileAsync = promisify(execFile)

const SCHEDULER_DIR = join(__dirname, '../../scheduler')
const SCRIPTS_DIR = join(SCHEDULER_DIR, 'scripts')
const DB_PATH = join(SCHEDULER_DIR, 'tasks.db')

export type ScheduleType = 'once' | 'recurring'
export type Frequency = 'MINUTE' | 'HOURLY' | 'DAILY' | 'WEEKLY'
export type ScriptType = 'python' | 'powershell'

export interface TaskInput {
  name: string
  description?: string
  scheduleType: ScheduleType
  runAt?: string // ISO datetime, required for 'once'
  frequency?: Frequency // required for 'recurring'
  time?: string // HH:MM 24h, required for DAILY/WEEKLY, start time for MINUTE/HOURLY
  days?: string // comma-separated e.g. "MON,WED,FRI", for WEEKLY
  intervalMinutes?: number // repeat interval for MINUTE/HOURLY
  scriptType: ScriptType
  scriptContent: string
}

interface TaskRow {
  id: number
  name: string
  description: string | null
  schedule_type: string
  run_at: string | null
  frequency: string | null
  time: string | null
  days: string | null
  interval_minutes: number | null
  script_type: string
  script_content: string
  script_path: string | null
  schtask_name: string | null
  status: string
  created_at: string
  confirmed_at: string | null
}

let db: DatabaseSync | undefined

function getDb(): DatabaseSync {
  if (!db) {
    db = new DatabaseSync(DB_PATH)
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        schedule_type TEXT NOT NULL,
        run_at TEXT,
        frequency TEXT,
        time TEXT,
        days TEXT,
        interval_minutes INTEGER,
        script_type TEXT NOT NULL,
        script_content TEXT NOT NULL,
        script_path TEXT,
        schtask_name TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        confirmed_at TEXT
      )
    `)
  }
  return db
}

async function ensureDirs(): Promise<void> {
  await mkdir(SCRIPTS_DIR, { recursive: true })
}

function describeSchedule(task: Pick<TaskRow, 'schedule_type' | 'run_at' | 'frequency' | 'time' | 'days' | 'interval_minutes'>): string {
  if (task.schedule_type === 'once') return `once at ${task.run_at}`
  if (task.frequency === 'WEEKLY') return `weekly on ${task.days} at ${task.time}`
  if (task.frequency === 'DAILY') return `daily at ${task.time}`
  return `every ${task.interval_minutes} ${task.frequency === 'HOURLY' ? 'hour(s)' : 'minute(s)'} starting at ${task.time}`
}

function buildScheduleArgs(task: TaskRow): string[] {
  if (task.schedule_type === 'once') {
    const dt = new Date(task.run_at!)
    const mm = String(dt.getMonth() + 1).padStart(2, '0')
    const dd = String(dt.getDate()).padStart(2, '0')
    const hh = String(dt.getHours()).padStart(2, '0')
    const min = String(dt.getMinutes()).padStart(2, '0')
    return ['/sc', 'ONCE', '/sd', `${mm}/${dd}/${dt.getFullYear()}`, '/st', `${hh}:${min}`]
  }

  const args = ['/sc', task.frequency!]
  if (task.frequency === 'WEEKLY' && task.days) args.push('/d', task.days)
  if ((task.frequency === 'MINUTE' || task.frequency === 'HOURLY') && task.interval_minutes) {
    args.push('/mo', String(task.interval_minutes))
  }
  if (task.time) args.push('/st', task.time)
  return args
}

async function registerSchtask(task: TaskRow, schtaskName: string, scriptPath: string): Promise<void> {
  let taskToRun: string
  if (task.script_type === 'python') {
    const { SCHEDULER_PYTHON_PATH } = loadSchedulerConfig()
    taskToRun = `"${SCHEDULER_PYTHON_PATH}" "${scriptPath}"`
  } else {
    taskToRun = `powershell.exe -ExecutionPolicy Bypass -File "${scriptPath}"`
  }

  const args = ['/create', '/tn', schtaskName, '/tr', taskToRun, ...buildScheduleArgs(task), '/f']
  await execFileAsync('schtasks', args)
}

async function unregisterSchtask(schtaskName: string): Promise<void> {
  try {
    await execFileAsync('schtasks', ['/delete', '/tn', schtaskName, '/f'])
  } catch {
    // Already gone or never registered -- fine, this is best-effort cleanup.
  }
}

/** Stages a task without scheduling anything yet -- confirmTask() actually registers it. */
export async function proposeTask(input: TaskInput): Promise<string> {
  await ensureDirs()
  const createdAt = new Date().toISOString()

  const result = getDb()
    .prepare(
      `INSERT INTO tasks
        (name, description, schedule_type, run_at, frequency, time, days, interval_minutes, script_type, script_content, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
    .run(
      input.name,
      input.description ?? null,
      input.scheduleType,
      input.runAt ?? null,
      input.frequency ?? null,
      input.time ?? null,
      input.days ?? null,
      input.intervalMinutes ?? null,
      input.scriptType,
      input.scriptContent,
      createdAt
    )

  const id = Number(result.lastInsertRowid)
  const schedule = describeSchedule({
    schedule_type: input.scheduleType,
    run_at: input.runAt ?? null,
    frequency: input.frequency ?? null,
    time: input.time ?? null,
    days: input.days ?? null,
    interval_minutes: input.intervalMinutes ?? null
  })

  return (
    `Proposed task #${id}: "${input.name}" (${schedule}), a ${input.scriptType} script. ` +
    `Not yet scheduled -- call confirm_task with id ${id} once the user approves.\n\n` +
    `Script:\n${input.scriptContent}`
  )
}

function getTaskOrThrow(id: number): TaskRow {
  const row = getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as TaskRow | undefined
  if (!row) throw new Error(`No task found with id ${id}`)
  return row
}

/** Writes the script file and registers the task with Windows Task Scheduler. */
export async function confirmTask(id: number): Promise<string> {
  await ensureDirs()
  const task = getTaskOrThrow(id)
  if (task.status === 'active') return `Task #${id} is already active.`

  const ext = task.script_type === 'python' ? 'py' : 'ps1'
  const scriptPath = join(SCRIPTS_DIR, `${id}.${ext}`)
  await writeFile(scriptPath, task.script_content, 'utf-8')

  const schtaskName = `JARVIS_${id}_${task.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  await registerSchtask(task, schtaskName, scriptPath)

  getDb()
    .prepare(
      "UPDATE tasks SET script_path = ?, schtask_name = ?, status = 'active', confirmed_at = ? WHERE id = ?"
    )
    .run(scriptPath, schtaskName, new Date().toISOString(), id)

  return `Task #${id} ("${task.name}") is now scheduled: ${describeSchedule(task)}.`
}

export async function listTasks(): Promise<string> {
  const rows = getDb().prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as unknown as TaskRow[]
  if (rows.length === 0) return 'No scheduled tasks.'

  return rows
    .map(
      (row) =>
        `#${row.id} "${row.name}" [${row.status}] -- ${describeSchedule(row)} (${row.script_type})${
          row.description ? ` -- ${row.description}` : ''
        }`
    )
    .join('\n')
}

/** Updates a task's fields. If it was active, re-registers it (delete + recreate) to reflect the changes. */
export async function updateTask(id: number, changes: Partial<TaskInput>): Promise<string> {
  const task = getTaskOrThrow(id)
  const wasActive = task.status === 'active'

  if (wasActive && task.schtask_name) await unregisterSchtask(task.schtask_name)

  getDb()
    .prepare(
      `UPDATE tasks SET
        name = ?, description = ?, schedule_type = ?, run_at = ?, frequency = ?, time = ?, days = ?,
        interval_minutes = ?, script_type = ?, script_content = ?
       WHERE id = ?`
    )
    .run(
      changes.name ?? task.name,
      changes.description ?? task.description,
      changes.scheduleType ?? task.schedule_type,
      changes.runAt ?? task.run_at,
      changes.frequency ?? task.frequency,
      changes.time ?? task.time,
      changes.days ?? task.days,
      changes.intervalMinutes ?? task.interval_minutes,
      changes.scriptType ?? task.script_type,
      changes.scriptContent ?? task.script_content,
      id
    )

  if (wasActive) {
    await confirmTask(id) // re-writes the script file and re-registers with the updated fields
    return `Task #${id} updated and re-scheduled.`
  }
  return `Task #${id} updated (still pending confirmation).`
}

export async function deleteTask(id: number): Promise<string> {
  const task = getTaskOrThrow(id)
  if (task.schtask_name) await unregisterSchtask(task.schtask_name)
  if (task.script_path) await rm(task.script_path, { force: true })
  getDb().prepare('DELETE FROM tasks WHERE id = ?').run(id)
  return `Task #${id} ("${task.name}") deleted.`
}
