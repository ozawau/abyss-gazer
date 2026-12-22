import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CreateSubtaskDialog } from "../components/CreateSubtaskDialog";
import { TaskDetailDialog, type TaskDetailSave } from "../components/TaskDetailDialog";
import { TaskHoverCard, useTaskHover } from "../components/TaskHoverCard";
import { TaskLineageTitle } from "../components/TaskLineageTitle";
import { TaskRowMenu } from "../components/TaskRowMenu";
import { useI18n } from "../components/LocaleProvider";
import { useDismissOnAndroidBack } from "../lib/androidBack";
import { formatDateTime } from "../lib/dateDisplay";
import {
  Category,
  createTask,
  deleteTask,
  isTaskDeleted,
  listCategories,
  Task,
  updateTask,
} from "../lib/api";
import { isTaskUpcoming } from "../lib/taskSchedule";
import { isInTemplateTree } from "../lib/taskRecurrence";
import { applyAncestorFields, ancestorTasks, taskById } from "../lib/taskTree";
import { isAndroidDevice } from "../lib/viewport";

const PAGE_SIZE = 15;

interface UpcomingTasksViewProps {
  /** Tabs to the other task lists, shown in the header. */
  tabs?: ReactNode;
  tasks: Task[];
  onTasksChange: (tasks: Task[]) => void;
  onOpenTemplate?: (templateId: string) => void;
  categoryFilter: string;
  onCategoryFilterChange: (filter: string) => void;
  dataEpoch: number;
  checkinCategoryId?: string | null;
}

function startOfDayMs(ymd: string): number | null {
  if (!ymd) return null;
  const d = new Date(`${ymd}T00:00:00`);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function endOfDayMs(ymd: string): number | null {
  if (!ymd) return null;
  const d = new Date(`${ymd}T23:59:59.999`);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function UpcomingTasksView({
  tabs,
  tasks,
  onTasksChange,
  onOpenTemplate,
  categoryFilter,
  onCategoryFilterChange,
  dataEpoch,
  checkinCategoryId = null,
}: UpcomingTasksViewProps) {
  const { locale, t } = useI18n();
  const android = isAndroidDevice();
  const {
    hoverTaskId,
    hoverCardRef,
    cancelHoverHide,
    scheduleHoverHide,
    dismissHover,
    rowPointerHandlers,
  } = useTaskHover(android);
  const [categories, setCategories] = useState<Category[]>([]);
  const [titleQuery, setTitleQuery] = useState("");
  const [startFrom, setStartFrom] = useState("");
  const [startTo, setStartTo] = useState("");
  const [createdFrom, setCreatedFrom] = useState("");
  const [createdTo, setCreatedTo] = useState("");
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Task | null>(null);
  const deleteDialogRef = useRef<HTMLDivElement>(null);
  useDismissOnAndroidBack(pendingDelete != null, () => {
    if (!busy) setPendingDelete(null);
  }, deleteDialogRef);
  const [detailTask, setDetailTask] = useState<Task | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    task: Task;
    x: number;
    y: number;
  } | null>(null);
  const [subtaskParent, setSubtaskParent] = useState<Task | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    listCategories()
      .then((rows) => {
        if (!cancelled) setCategories(rows);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [dataEpoch]);

  const categoryMap = useMemo(() => {
    const map = new Map<string, Category>();
    for (const c of categories) map.set(c.id, c);
    return map;
  }, [categories]);

  const tasksById = useMemo(() => taskById(tasks), [tasks]);

  const filtered = useMemo(() => {
    const q = titleQuery.trim().toLowerCase();
    const startStart = startOfDayMs(startFrom);
    const startEnd = endOfDayMs(startTo);
    const createdStart = startOfDayMs(createdFrom);
    const createdEnd = endOfDayMs(createdTo);

    return tasks
      .filter(
        (t) =>
          !isTaskDeleted(t) &&
          isTaskUpcoming(t, nowMs) &&
          !isInTemplateTree(t, tasksById),
      )
      .filter((t) => {
        if (q && !t.title.toLowerCase().includes(q)) return false;
        if (categoryFilter === "none" && t.category_id) return false;
        if (
          categoryFilter !== "all" &&
          categoryFilter !== "none" &&
          t.category_id !== categoryFilter
        ) {
          return false;
        }
        const startAt = t.start_at ?? 0;
        if (startStart != null && startAt < startStart) return false;
        if (startEnd != null && startAt > startEnd) return false;
        if (createdStart != null && t.created_at < createdStart) return false;
        if (createdEnd != null && t.created_at > createdEnd) return false;
        return true;
      })
      .sort((a, b) => (a.start_at ?? 0) - (b.start_at ?? 0));
  }, [
    tasks,
    titleQuery,
    categoryFilter,
    startFrom,
    startTo,
    createdFrom,
    createdTo,
    nowMs,
  ]);

  useEffect(() => {
    setPage(1);
  }, [
    titleQuery,
    categoryFilter,
    startFrom,
    startTo,
    createdFrom,
    createdTo,
    nowMs,
  ]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );
  const hoverTask = hoverTaskId
    ? tasks.find((task) => task.id === hoverTaskId) ?? null
    : null;

  useEffect(() => {
    if (!hoverTaskId) return;
    if (pageItems.some((task) => task.id === hoverTaskId)) return;
    dismissHover();
  }, [hoverTaskId, pageItems, dismissHover]);

  async function startNow(task: Task) {
    setBusy(true);
    setError(null);
    try {
      const next = await updateTask({ id: task.id, start_at: null });
      onTasksChange(tasks.map((t) => (t.id === next.id ? next : t)));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    const task = pendingDelete;
    if (!task || busy) return;
    setBusy(true);
    setError(null);
    try {
      onTasksChange(await deleteTask(task.id));
      setPendingDelete(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveTaskDetail(input: TaskDetailSave) {
    if (!detailTask) return;
    const next = await updateTask({
      id: detailTask.id,
      title: input.title,
      ...(detailTask.parent_id ? {} : { category_id: input.category_id }),
      estimate_pomodoros: input.estimate_pomodoros,
      notes: input.notes,
      due_at: input.due_at,
      start_at: input.start_at,
      recurrence: input.recurrence,
      ...(input.checkin_weekdays !== undefined
        ? { checkin_weekdays: input.checkin_weekdays }
        : {}),
    });
    onTasksChange(applyAncestorFields(tasks, next));
    setDetailTask(next);
  }

  function clearFilters() {
    setTitleQuery("");
    onCategoryFilterChange("all");
    setStartFrom("");
    setStartTo("");
    setCreatedFrom("");
    setCreatedTo("");
  }

  return (
    <div className="view completed-tasks-view">
      <header className="view-header tasks-header-row">
        <div className="tasks-header-text">
          <h1>{t("upcoming.title")}</h1>
          <p>{t("upcoming.hint")}</p>
        </div>
        {tabs}
      </header>

      <div className="completed-filters">
        <label className="completed-filter-field">
          <span>{t("common.taskName")}</span>
          <input
            value={titleQuery}
            onChange={(e) => setTitleQuery(e.target.value)}
            placeholder={t("common.searchTitle")}
          />
        </label>
        <label className="completed-filter-field">
          <span>{t("common.category")}</span>
          <select
            value={categoryFilter}
            onChange={(e) => onCategoryFilterChange(e.target.value)}
          >
            <option value="all">{t("common.all")}</option>
            <option value="none">{t("common.uncategorized")}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <div className="completed-filter-field">
          <span>{t("upcoming.startDate")}</span>
          <div className="completed-date-range">
            <input
              type="date"
              value={startFrom}
              onChange={(e) => setStartFrom(e.target.value)}
              aria-label={t("upcoming.startFrom")}
            />
            <span className="completed-date-sep">{t("common.to")}</span>
            <input
              type="date"
              value={startTo}
              onChange={(e) => setStartTo(e.target.value)}
              aria-label={t("upcoming.startTo")}
            />
          </div>
        </div>
        <div className="completed-filter-field">
          <span>{t("upcoming.createdDate")}</span>
          <div className="completed-date-range">
            <input
              type="date"
              value={createdFrom}
              onChange={(e) => setCreatedFrom(e.target.value)}
              aria-label={t("upcoming.createdFrom")}
            />
            <span className="completed-date-sep">{t("common.to")}</span>
            <input
              type="date"
              value={createdTo}
              onChange={(e) => setCreatedTo(e.target.value)}
              aria-label={t("upcoming.createdTo")}
            />
          </div>
        </div>
        <div className="completed-filter-field completed-filter-actions">
          <span aria-hidden>&nbsp;</span>
          <button
            type="button"
            className="secondary-btn completed-filter-clear"
            onClick={clearFilters}
          >
            {t("upcoming.clear")}
          </button>
        </div>
      </div>

      {error && <p className="error-banner">{error}</p>}

      <div className="completed-list-meta">
        {t("common.countItems", { count: filtered.length })}
        {filtered.length > 0 && (
          <>
            {t("common.pageOf", { page: safePage, pages: totalPages })}
          </>
        )}
      </div>

      {pageItems.length === 0 ? (
        <p className="completed-empty">{t("upcoming.empty")}</p>
      ) : (
        <ul className="completed-list">
          {pageItems.map((task) => {
            const category = task.category_id
              ? categoryMap.get(task.category_id)
              : null;
            return (
              <li
                key={task.id}
                className="completed-row"
                {...rowPointerHandlers(task.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRowMenu({ task, x: e.clientX, y: e.clientY });
                }}
              >
                <div className="completed-row-main">
                  <TaskLineageTitle task={task} byId={tasksById} />
                  <div className="completed-row-meta">
                    {category ? (
                      <span className="task-category-tag">
                        <span
                          className="category-swatch"
                          style={{ background: category.color }}
                          aria-hidden
                        />
                        {category.name}
                      </span>
                    ) : (
                      <span className="completed-meta-muted">{t("common.uncategorized")}</span>
                    )}
                    <span>{t("upcoming.starts", { time: formatDateTime(task.start_at, locale) })}</span>
                    <span>{t("common.createdAt", { time: formatDateTime(task.created_at, locale) })}</span>
                  </div>
                </div>
                <div className="completed-row-actions">
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busy}
                    onClick={() => setDetailTask(task)}
                  >
                    {t("common.edit")}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busy}
                    onClick={() => void startNow(task)}
                  >
                    {t("upcoming.startNow")}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn danger"
                    disabled={busy}
                    onClick={() => setPendingDelete(task)}
                  >
                    {t("common.delete")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {filtered.length > PAGE_SIZE && (
        <div className="completed-pagination">
          <button
            type="button"
            className="secondary-btn"
            disabled={safePage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            {t("common.prevPage")}
          </button>
          <span className="completed-page-indicator">
            {safePage} / {totalPages}
          </span>
          <button
            type="button"
            className="secondary-btn"
            disabled={safePage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
          >
            {t("common.nextPage")}
          </button>
        </div>
      )}

      {pendingDelete && (
        <div
          ref={deleteDialogRef}
          className="modal-backdrop"
          role="presentation"
          onClick={() => !busy && setPendingDelete(null)}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>{t("common.deleteTask")}</h2>
            <div className="delete-confirm">
              <p>
                {tasks.some((task) => task.parent_id === pendingDelete.id)
                  ? t("common.deleteTaskWithChildren", { title: pendingDelete.title })
                  : t("common.deleteTaskBody", { title: pendingDelete.title })}
              </p>
              <div className="delete-confirm-actions">
                <button
                  type="button"
                  className="secondary-btn"
                  disabled={busy}
                  onClick={() => setPendingDelete(null)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="danger-btn"
                  disabled={busy}
                  onClick={() => void confirmDelete()}
                >
                  {t("common.confirmDelete")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <TaskDetailDialog
        open={!!detailTask}
        task={detailTask}
        categories={categories}
        onClose={() => setDetailTask(null)}
        onSave={saveTaskDetail}
        checkinCategoryId={checkinCategoryId}
        onCreateSubtask={async (title) => {
          if (!detailTask) return;
          const created = await createTask({
            title,
            parent_id: detailTask.id,
          });
          onTasksChange([created, ...tasks]);
        }}
      />

      <CreateSubtaskDialog
        open={!!subtaskParent}
        onClose={() => setSubtaskParent(null)}
        onCreate={async (title) => {
          if (!subtaskParent) return;
          const created = await createTask({
            title,
            parent_id: subtaskParent.id,
          });
          onTasksChange([created, ...tasks]);
        }}
      />

      {hoverTask && (
        <TaskHoverCard
          cardRef={hoverCardRef}
          task={hoverTask}
          parents={ancestorTasks(hoverTask, tasksById).reverse()}
          category={
            hoverTask.category_id
              ? categoryMap.get(hoverTask.category_id) ?? null
              : null
          }
          pinned={android}
          onDismiss={dismissHover}
          onHoverStart={android ? undefined : cancelHoverHide}
          onHoverEnd={android ? undefined : scheduleHoverHide}
        />
      )}

      {rowMenu && (
        <TaskRowMenu
          x={rowMenu.x}
          y={rowMenu.y}
          onClose={() => setRowMenu(null)}
          onEdit={() => {
            setDetailTask(rowMenu.task);
            setRowMenu(null);
          }}
          onOpenTemplate={
            onOpenTemplate &&
            rowMenu.task.recurrence_source_id &&
            tasksById.has(rowMenu.task.recurrence_source_id)
              ? () => {
                  const templateId = rowMenu.task.recurrence_source_id;
                  setRowMenu(null);
                  if (templateId) onOpenTemplate(templateId);
                }
              : undefined
          }
          onCreateSubtask={() => {
            setSubtaskParent(rowMenu.task);
            setRowMenu(null);
          }}
          onDelete={() => {
            setPendingDelete(rowMenu.task);
            setRowMenu(null);
          }}
        />
      )}
    </div>
  );
}
