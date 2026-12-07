import type { PostgrestError } from '@supabase/supabase-js'
import { format } from 'date-fns'
import { unwrap } from '@/lib/errors'
import { supabase } from '@/lib/supabase'
import {
  canEdit,
  type CredentialField,
  type EnvironmentKind,
  type ProjectRole,
  type ProjectStatus,
  type RepoProvider,
  type TaskPriority,
} from '@/lib/types'

/*
 * Export every Project the current user can access into one JSON document.
 * Each table is read flat (RLS already limits rows to the user's Projects) and the tree is
 * assembled here, so the export never misses rows the way nested embeds can.
 */

export const EXPORT_FORMAT = 'prologue-export'
export const EXPORT_VERSION = 1

interface PersonRef {
  display_name: string
  email: string
}

export interface ProjectsExport {
  format: typeof EXPORT_FORMAT
  version: typeof EXPORT_VERSION
  exported_at: string
  exported_by: PersonRef | null
  /** Whether .env files and Credentials were requested. Only Owners and Editors can read them. */
  includes_secrets: boolean
  projects: ExportedProject[]
}

export interface ExportedProject {
  id: string
  name: string
  description: string
  status: ProjectStatus
  tags: string[]
  my_role: ProjectRole
  pinned: boolean
  owner: PersonRef | null
  created_at: string | null
  last_activity_at: string
  members: (PersonRef & { role: ProjectRole; joined_at: string })[]
  quick_links: { label: string; url: string }[]
  repository: ExportedRepository | null
  board: {
    labels: { name: string; color: string }[]
    columns: ExportedColumn[]
  }
}

interface ExportedRepository {
  name: string
  url: string
  provider: RepoProvider | null
  environments: ExportedEnvironment[]
}

interface ExportedEnvironment {
  name: string
  kind: EnvironmentKind
  branch: string
  version: string | null
  releases: { version: string; released_at: string; notes: string; author: string | null }[]
  /** Present only when secrets were requested. null when there is none or the user can't read it. */
  env_file?: string | null
  credentials?: { label: string; fields: CredentialField[] }[]
}

interface ExportedColumn {
  name: string
  is_done: boolean
  tasks: ExportedTask[]
}

interface ExportedTask {
  title: string
  description: string
  priority: TaskPriority
  due_date: string | null
  assignee: PersonRef | null
  labels: string[]
  created_by: string | null
  created_at: string
  updated_at: string
}

const PAGE_SIZE = 1000

/** Reads every row of a query, page by page (PostgREST caps a response at ~1000 rows). */
async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: PostgrestError | null }>,
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const batch = unwrap(await page(from, from + PAGE_SIZE - 1)) ?? []
    rows.push(...batch)
    if (batch.length < PAGE_SIZE) return rows
  }
}

const byPosition = <T extends { position: number; created_at: string }>(a: T, b: T) =>
  a.position - b.position || a.created_at.localeCompare(b.created_at)

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    const group = groups.get(k)
    if (group) group.push(row)
    else groups.set(k, [row])
  }
  return groups
}

export async function buildProjectsExport({
  userId,
  includeSecrets,
}: {
  userId: string
  includeSecrets: boolean
}): Promise<ProjectsExport> {
  const [
    cards,
    projects,
    profiles,
    members,
    quickLinks,
    repositories,
    environments,
    versions,
    releases,
    columns,
    labels,
    tasks,
    taskLabels,
    envFiles,
    credentials,
  ] = await Promise.all([
    fetchAll((f, t) => supabase.from('project_cards').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('projects').select('id, owner_id, created_at').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('profiles').select('id, display_name, email').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('project_members').select('*').order('project_id').order('user_id').range(f, t)),
    fetchAll((f, t) => supabase.from('quick_links').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('repositories').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('environments').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('environment_versions').select('environment_id, version').order('environment_id').range(f, t)),
    fetchAll((f, t) => supabase.from('releases').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('board_columns').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('labels').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('tasks').select('*').order('id').range(f, t)),
    fetchAll((f, t) => supabase.from('task_labels').select('*').order('task_id').order('label_id').range(f, t)),
    includeSecrets
      ? fetchAll((f, t) =>
          supabase.from('environment_env_files').select('environment_id, content').order('environment_id').range(f, t),
        )
      : Promise.resolve([]),
    includeSecrets
      ? fetchAll((f, t) => supabase.from('environment_credentials').select('*').order('id').range(f, t))
      : Promise.resolve([]),
  ])

  const people = new Map(profiles.map((p) => [p.id, { display_name: p.display_name, email: p.email }]))
  const person = (id: string | null) => (id ? (people.get(id) ?? null) : null)
  const projectRows = new Map(projects.map((p) => [p.id, p]))
  const versionByEnv = new Map(versions.map((v) => [v.environment_id, v.version]))
  const envFileByEnv = new Map(envFiles.map((e) => [e.environment_id, e.content]))
  const labelName = new Map(labels.map((l) => [l.id, l.name]))

  const membersByProject = groupBy(members, (m) => m.project_id)
  const linksByProject = groupBy(quickLinks, (l) => l.project_id)
  const reposByProject = groupBy(repositories, (r) => r.project_id)
  const envsByRepo = groupBy(environments, (e) => e.repository_id)
  const releasesByEnv = groupBy(releases, (r) => r.environment_id)
  const credentialsByEnv = groupBy(credentials, (c) => c.environment_id)
  const columnsByProject = groupBy(columns, (c) => c.project_id)
  const labelsByProject = groupBy(labels, (l) => l.project_id)
  const tasksByColumn = groupBy(tasks, (t) => t.column_id)
  const labelsByTask = groupBy(taskLabels, (tl) => tl.task_id)

  const exportEnvironment = (env: (typeof environments)[number], secretsReadable: boolean): ExportedEnvironment => {
    const exported: ExportedEnvironment = {
      name: env.name,
      kind: env.kind,
      branch: env.branch,
      version: versionByEnv.get(env.id) ?? null,
      releases: [...(releasesByEnv.get(env.id) ?? [])]
        .sort((a, b) => b.released_at.localeCompare(a.released_at) || b.created_at.localeCompare(a.created_at))
        .map((r) => ({
          version: r.version,
          released_at: r.released_at,
          notes: r.notes,
          author: person(r.created_by)?.display_name ?? null,
        })),
    }
    if (includeSecrets) {
      exported.env_file = secretsReadable ? (envFileByEnv.get(env.id) ?? null) : null
      exported.credentials = secretsReadable
        ? [...(credentialsByEnv.get(env.id) ?? [])]
            .sort(byPosition)
            .map((c) => ({ label: c.label, fields: c.fields as unknown as CredentialField[] }))
        : []
    }
    return exported
  }

  const exportedProjects = [...cards]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((card): ExportedProject => {
      const row = projectRows.get(card.id)
      const repo = [...(reposByProject.get(card.id) ?? [])].sort(byPosition)[0]
      return {
        id: card.id,
        name: card.name,
        description: card.description,
        status: card.status,
        tags: card.tech_tags,
        my_role: card.my_role,
        pinned: Boolean(card.pinned_at),
        owner: person(row?.owner_id ?? null),
        created_at: row?.created_at ?? null,
        last_activity_at: card.last_activity_at,
        members: (membersByProject.get(card.id) ?? [])
          .map((m) => ({
            display_name: person(m.user_id)?.display_name ?? 'Member',
            email: person(m.user_id)?.email ?? '',
            role: m.role,
            joined_at: m.joined_at,
          }))
          .sort((a, b) => a.joined_at.localeCompare(b.joined_at)),
        quick_links: [...(linksByProject.get(card.id) ?? [])].sort(byPosition).map((l) => ({ label: l.label, url: l.url })),
        repository: repo
          ? {
              name: repo.name,
              url: repo.url,
              provider: repo.provider,
              environments: [...(envsByRepo.get(repo.id) ?? [])]
                .sort(byPosition)
                .map((env) => exportEnvironment(env, canEdit(card.my_role))),
            }
          : null,
        board: {
          labels: [...(labelsByProject.get(card.id) ?? [])]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((l) => ({ name: l.name, color: l.color })),
          columns: [...(columnsByProject.get(card.id) ?? [])].sort(byPosition).map((col) => ({
            name: col.name,
            is_done: col.is_done,
            tasks: [...(tasksByColumn.get(col.id) ?? [])].sort(byPosition).map((t) => ({
              title: t.title,
              description: t.description,
              priority: t.priority,
              due_date: t.due_date,
              assignee: person(t.assignee_id),
              labels: (labelsByTask.get(t.id) ?? []).flatMap((tl) => labelName.get(tl.label_id) ?? []),
              created_by: person(t.created_by)?.display_name ?? null,
              created_at: t.created_at,
              updated_at: t.updated_at,
            })),
          })),
        },
      }
    })

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    exported_by: person(userId),
    includes_secrets: includeSecrets,
    projects: exportedProjects,
  }
}

/** Saves the export as `prologue-projects-YYYY-MM-DD.json` through a temporary download link. */
export function downloadProjectsExport(data: ProjectsExport) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `prologue-projects-${format(new Date(data.exported_at), 'yyyy-MM-dd')}.json`
  document.body.append(link)
  link.click()
  link.remove()
  // Give the browser a moment to start the download before the URL goes away.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
