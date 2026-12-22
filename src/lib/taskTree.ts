import type { Task } from "./api";

export interface TaskNode {
  task: Task;
  depth: number;
  hasChildren: boolean;
}

export function taskById(tasks: Task[]): Map<string, Task> {
  return new Map(tasks.map((task) => [task.id, task]));
}

export function childrenByParent(tasks: Task[]): Map<string | null, Task[]> {
  const map = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const key = task.parent_id;
    const list = map.get(key) ?? [];
    list.push(task);
    map.set(key, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at);
  }
  return map;
}

function priorityRank(task: Task): number {
  if (task.priority === "high") return 0;
  if (task.priority === "low") return 2;
  return 1;
}

/**
 * Where each task sits in the task list, counting from the top: priority
 * groups first, then each tree in its saved order with subtasks under their
 * parent. Lists that show a few of these tasks sort by it to match.
 */
export function taskListRank(tasks: Task[]): Map<string, number> {
  const byId = taskById(tasks);
  const byParent = childrenByParent(tasks);
  const roots = tasks
    .filter((task) => !task.parent_id || !byId.has(task.parent_id))
    .sort(
      (a, b) =>
        priorityRank(a) - priorityRank(b) ||
        a.sort_order - b.sort_order ||
        a.created_at - b.created_at,
    );
  const rank = new Map<string, number>();
  function visit(task: Task) {
    if (rank.has(task.id)) return;
    rank.set(task.id, rank.size);
    for (const child of byParent.get(task.id) ?? []) visit(child);
  }
  for (const root of roots) visit(root);
  return rank;
}

/** Sort tasks into task-list order (see {@link taskListRank}). */
export function inTaskListOrder<T extends Task>(items: T[], rank: Map<string, number>): T[] {
  const last = rank.size;
  return [...items].sort((a, b) => (rank.get(a.id) ?? last) - (rank.get(b.id) ?? last));
}

export function childIdSet(tasks: Task[]): Set<string> {
  const parents = new Set<string>();
  for (const task of tasks) {
    if (task.parent_id) parents.add(task.parent_id);
  }
  return parents;
}

export function isLeafTask(task: Task, tasks: Task[]): boolean {
  return !childIdSet(tasks).has(task.id);
}

export function leafTasks(tasks: Task[]): Task[] {
  const parents = childIdSet(tasks);
  return tasks.filter((task) => !parents.has(task.id));
}

export function rootIdOf(task: Task, byId: Map<string, Task>): string {
  let current = task;
  const seen = new Set<string>([current.id]);
  while (current.parent_id) {
    const parent = byId.get(current.parent_id);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    current = parent;
  }
  return current.id;
}

export function descendantIds(rootId: string, tasks: Task[]): string[] {
  const byParent = childrenByParent(tasks);
  const ids: string[] = [];
  const stack = [...(byParent.get(rootId) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    ids.push(next.id);
    const kids = byParent.get(next.id);
    if (kids) stack.push(...kids);
  }
  return ids;
}

/** `父任务 · 子任务`, walking from the root down to this task. */
export function formatTaskLineage(task: Task, byId: Map<string, Task>): string {
  const ancestors = ancestorTasks(task, byId);
  if (ancestors.length === 0) return task.title;
  return [...ancestors]
    .reverse()
    .map((item) => item.title)
    .concat(task.title)
    .join(" · ");
}

export function ancestorTasks(task: Task, byId: Map<string, Task>): Task[] {
  const chain: Task[] = [];
  let current = task;
  const seen = new Set<string>();
  while (current.parent_id && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = byId.get(current.parent_id);
    if (!parent) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Keep visible tasks plus any ancestors so the tree still has context. */
export function withAncestors(visible: Task[], all: Task[]): Task[] {
  const byId = taskById(all);
  const kept = new Map(visible.map((task) => [task.id, task]));
  for (const task of visible) {
    for (const ancestor of ancestorTasks(task, byId)) {
      if (!kept.has(ancestor.id)) kept.set(ancestor.id, ancestor);
    }
  }
  return [...kept.values()];
}

export function applyAncestorFields(tasks: Task[], ancestor: Task): Task[] {
  const ids = new Set(descendantIds(ancestor.id, tasks));
  return tasks.map((task) => {
    if (task.id === ancestor.id) return ancestor;
    if (!ids.has(task.id)) return task;
    return {
      ...task,
      category_id: ancestor.category_id,
      priority: ancestor.priority,
    };
  });
}

export function removeTaskTree(tasks: Task[], id: string): Task[] {
  const ids = new Set([id, ...descendantIds(id, tasks)]);
  return tasks.filter((task) => !ids.has(task.id));
}

export function flattenTaskTree(
  tasks: Task[],
  collapsedIds: Set<string>,
  roots: Task[],
): TaskNode[] {
  const byParent = childrenByParent(tasks);
  const out: TaskNode[] = [];

  function walk(task: Task, depth: number) {
    const children = byParent.get(task.id) ?? [];
    out.push({
      task,
      depth,
      hasChildren: children.length > 0,
    });
    if (collapsedIds.has(task.id)) return;
    for (const child of children) walk(child, depth + 1);
  }

  for (const root of roots) walk(root, 0);
  return out;
}
