import { useI18n } from "./LocaleProvider";
import type { MessageKey } from "../lib/i18n";
import { TASKS_SUB_NAV, type TasksSubPage } from "../lib/tasksNav";

const PAGE_LABEL: Record<TasksSubPage, MessageKey> = {
  active: "nav.current",
  upcoming: "nav.upcoming",
  completed: "nav.completed",
  deleted: "nav.deleted",
  templates: "nav.templates",
};

interface TasksTabsProps {
  activePage: TasksSubPage;
  onNavigate: (page: TasksSubPage) => void;
}

/** The task lists, as tabs in each list's header like the calendar's modes. */
export function TasksTabs({ activePage, onNavigate }: TasksTabsProps) {
  const { t } = useI18n();
  return (
    <div className="calendar-mode-tabs tasks-tabs" role="tablist" aria-label={t("nav.subPages")}>
      {TASKS_SUB_NAV.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={activePage === item.id}
          className={`calendar-mode-tab${activePage === item.id ? " is-active" : ""}`}
          onClick={() => onNavigate(item.id)}
        >
          {t(PAGE_LABEL[item.id])}
        </button>
      ))}
    </div>
  );
}
