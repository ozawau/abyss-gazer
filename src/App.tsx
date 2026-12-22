import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LocaleProvider, publishSystemSettings, useI18n } from "./components/LocaleProvider";
import { SettingsDialog } from "./components/SettingsDialog";
import { Sidebar } from "./components/Sidebar";
import { TasksTabs } from "./components/TasksTabs";
import {
  DEFAULT_POMODORO_SETTINGS,
  DEFAULT_SYSTEM_SETTINGS,
  getPomodoroSettings,
  getSystemSettings,
  isTaskDeleted,
  listTasks,
  PomodoroSettings,
  reopenDatabase,
  setSystemSettings as persistSystemSettings,
  SystemSettings,
  Task,
} from "./lib/api";
import { initCnHolidayData, useCnHolidayRevision } from "./lib/cnHolidayData";
import { materializeRecurringTasks } from "./lib/taskRecurrence";
import { type GanttActivityMode } from "./lib/gantt";
import { syncPomodoroPresence } from "./lib/pomodoroPresence";
import { type PomodoroTick } from "./lib/pomodoroTimer";
import { NAV_ITEMS, ViewId } from "./lib/nav";
import { ANDROID_BACK_EVENT, dismissTopAndroidPopup, useDismissOnAndroidBack } from "./lib/androidBack";
import { cancelActiveSync, configureDataSync, runSyncCycle } from "./lib/dataSync";
import { notifyLocalTodayRefresh } from "./lib/useLocalToday";
import { isAndroidDevice, useNarrowViewport } from "./lib/viewport";
import { formatTaskLineage, inTaskListOrder, taskById, taskListRank } from "./lib/taskTree";
import type { TasksSubPage } from "./lib/tasksNav";
import { CompletedTasksView } from "./views/CompletedTasksView";
import { CalendarView } from "./views/CalendarView";
import { CheckinView } from "./views/CheckinView";
import { GanttView } from "./views/GanttView";
import { PomodoroView, type PomodoroPlayRequest } from "./views/PomodoroView";
import { CategoryFilter, TasksView } from "./views/TasksView";
import { UpcomingTasksView } from "./views/UpcomingTasksView";
import { TrayCalendar } from "./views/TrayCalendar";
import { StatisticsView } from "./views/StatisticsView";
import "./styles/app.css";

function isTrayCalendarWindow(): boolean {
  if (new URLSearchParams(window.location.search).get("view") === "tray-calendar") {
    return true;
  }
  try {
    return getCurrentWindow().label === "tray-calendar";
  } catch {
    return false;
  }
}

function ViewSlot({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={active ? "view-slot" : "view-slot is-hidden"}
      aria-hidden={!active}
      inert={!active}
    >
      {children}
    </div>
  );
}

function MainApp() {
  const { locale, t } = useI18n();

  useLayoutEffect(() => {
    try {
      void getCurrentWindow().show();
    } catch {
      /* Outside the Tauri webview there is no window to show. */
    }
  }, []);
  const [activeView, setActiveView] = useState<ViewId>("checkin");
  const [statisticsTab, setStatisticsTab] = useState<"statistics" | "gantt">("statistics");
  useEffect(() => {
    const openCheckin = () => setActiveView("checkin");
    const win = window as Window & {
      __abyssCheckinReady?: boolean;
      __abyssPendingCheckin?: boolean;
    };
    window.addEventListener("abyss-open-checkin", openCheckin);
    if (win.__abyssPendingCheckin) {
      win.__abyssPendingCheckin = false;
      openCheckin();
    }
    win.__abyssCheckinReady = true;
    return () => {
      win.__abyssCheckinReady = false;
      window.removeEventListener("abyss-open-checkin", openCheckin);
    };
  }, []);
  const [tasksSubPage, setTasksSubPage] = useState<TasksSubPage>("active");
  const [mountedViews, setMountedViews] = useState<ReadonlySet<ViewId>>(
    () => new Set<ViewId>(["checkin"]),
  );
  const [mountedTaskPages, setMountedTaskPages] = useState<
    ReadonlySet<TasksSubPage>
  >(() => new Set<TasksSubPage>());
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  /** Tasks in the pomodoro, in the order they joined. */
  const [pomodoroTaskIds, setPomodoroTaskIds] = useState<string[]>([]);
  const [pomodoroTiming, setPomodoroTiming] = useState(false);
  const [pomodoroTick, setPomodoroTick] = useState<PomodoroTick | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pomodoroPlay, setPomodoroPlay] = useState<PomodoroPlayRequest | null>(null);
  const [pomodoroFullscreen, setPomodoroFullscreen] = useState(false);
  const pomodoroFullscreenRef = useRef(pomodoroFullscreen);
  pomodoroFullscreenRef.current = pomodoroFullscreen;
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const [tasksCategoryFilter, setTasksCategoryFilter] =
    useState<CategoryFilter>("all");
  const [upcomingCategoryFilter, setUpcomingCategoryFilter] =
    useState<CategoryFilter>("all");
  const [completedCategoryFilter, setCompletedCategoryFilter] =
    useState<CategoryFilter>("all");
  const [deletedCategoryFilter, setDeletedCategoryFilter] =
    useState<CategoryFilter>("all");
  const [templatesCategoryFilter, setTemplatesCategoryFilter] =
    useState<CategoryFilter>("all");
  const [templateFocusId, setTemplateFocusId] = useState<string | null>(null);
  const [ganttCategoryFilter, setGanttCategoryFilter] =
    useState<CategoryFilter>("all");
  const [calendarCategoryFilter, setCalendarCategoryFilter] =
    useState<CategoryFilter>("all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cancelSyncOpen, setCancelSyncOpen] = useState(false);
  const cancelSyncRef = useRef<HTMLDivElement>(null);
  useDismissOnAndroidBack(cancelSyncOpen, () => setCancelSyncOpen(false), cancelSyncRef);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const systemReady = useRef(false);
  const [pomodoroSettings, setPomodoroSettings] = useState<PomodoroSettings>(
    DEFAULT_POMODORO_SETTINGS,
  );
  const [systemSettings, setSystemSettings] = useState<SystemSettings>(
    DEFAULT_SYSTEM_SETTINGS,
  );
  const [dataEpoch, setDataEpoch] = useState(0);
  useEffect(() => {
    const refresh = () => setDataEpoch((n) => n + 1);
    window.addEventListener("abyss-checkin-changed", refresh);
    return () => window.removeEventListener("abyss-checkin-changed", refresh);
  }, []);
  const tasksLoadGen = useRef(0);
  const recurrenceSettled = useRef(new Set<string>());
  const recurrenceRunning = useRef(false);
  const recurrenceMounted = useRef(true);
  const holidayRevision = useCnHolidayRevision();

  useEffect(() => {
    initCnHolidayData();
  }, []);

  useEffect(() => {
    recurrenceMounted.current = true;
    return () => {
      recurrenceMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!tasks.some((task) => task.recurrence)) return;
    const run = () => {
      if (recurrenceRunning.current) return;
      recurrenceRunning.current = true;
      void materializeRecurringTasks(tasks, recurrenceSettled.current)
        .then(async (outcome) => {
          for (const key of outcome.settled) recurrenceSettled.current.add(key);
          if (!recurrenceMounted.current || outcome.created.length === 0) return;
          const gen = ++tasksLoadGen.current;
          const rows = await listTasks();
          if (recurrenceMounted.current && tasksLoadGen.current === gen) setTasks(rows);
        })
        .catch(() => {
          /* The next tick retries days that were not settled. */
        })
        .finally(() => {
          recurrenceRunning.current = false;
        });
    };
    run();
    const timer = window.setInterval(run, 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tasks, holidayRevision]);

  useEffect(() => {
    notifyLocalTodayRefresh();
  }, [activeView, tasksSubPage]);

  useEffect(() => {
    let cancelled = false;
    const gen = tasksLoadGen.current;
    listTasks()
      .then((rows) => {
        if (!cancelled && tasksLoadGen.current === gen) setTasks(rows);
      })
      .catch((err) => {
        if (!cancelled && tasksLoadGen.current === gen) setLoadError(String(err));
      });
    getPomodoroSettings()
      .then((settings) => {
        if (!cancelled) {
          setPomodoroSettings({ ...DEFAULT_POMODORO_SETTINGS, ...settings });
        }
      })
      .catch(() => {
        /* keep defaults */
      });
    getSystemSettings()
      .then((settings) => {
        if (!cancelled) {
          systemReady.current = true;
          const merged = { ...DEFAULT_SYSTEM_SETTINGS, ...settings };
          setSystemSettings(merged);
          publishSystemSettings(merged);
          setSidebarOpen(!settings.sidebarCollapsed);
        }
      })
      .catch(() => {
        /* keep defaults */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isAndroidDevice()) return;
    let cancelled = false;
    const onForeground = () => {
      const gen = ++tasksLoadGen.current;
      void (async () => {
        try {
          await reopenDatabase();
          if (cancelled || tasksLoadGen.current !== gen) return;
          const [rows, pomodoro] = await Promise.all([
            listTasks(),
            getPomodoroSettings(),
          ]);
          if (cancelled || tasksLoadGen.current !== gen) return;
          setTasks(rows);
          setPomodoroSettings({ ...DEFAULT_POMODORO_SETTINGS, ...pomodoro });
          setDataEpoch((n) => n + 1);
          setLoadError(null);
        } catch (err) {
          if (!cancelled && tasksLoadGen.current === gen) setLoadError(String(err));
        }
      })();
    };
    window.addEventListener("abyss-foreground", onForeground);
    return () => {
      cancelled = true;
      window.removeEventListener("abyss-foreground", onForeground);
    };
  }, []);

  const reloadAfterSync = useCallback(async () => {
    const gen = ++tasksLoadGen.current;
    const rows = await listTasks();
    if (tasksLoadGen.current !== gen) return;
    setTasks(rows);
    setDataEpoch((n) => n + 1);
    try {
      const pomodoro = await getPomodoroSettings();
      if (tasksLoadGen.current === gen) {
        setPomodoroSettings({ ...DEFAULT_POMODORO_SETTINGS, ...pomodoro });
      }
    } catch {
      /* keep the timings already on screen */
    }
  }, []);

  const syncToastMessages = useMemo(
    () => ({
      success: t("settings.syncToastOk"),
      failure: (detail: string) => t("settings.syncToastFail", { detail }),
      stopped: t("syncStopped"),
      disabled: t("nav.syncDisabled"),
    }),
    [t],
  );

  useEffect(() => {
    configureDataSync({
      syncEnabled: systemSettings.syncEnabled,
      syncOnDataChange: systemSettings.syncOnDataChange,
      messages: syncToastMessages,
      afterSuccess: reloadAfterSync,
    });

    if (!systemSettings.syncEnabled) return;

    void runSyncCycle();
    const ms = systemSettings.syncIntervalMinutes * 60_000;
    const id = window.setInterval(() => void runSyncCycle(), ms);
    return () => window.clearInterval(id);
  }, [
    systemSettings.syncEnabled,
    systemSettings.syncOnDataChange,
    systemSettings.syncIntervalMinutes,
    systemSettings.syncMethod,
    systemSettings.localBackupDir,
    systemSettings.gitCommitMessage,
    systemSettings.gitProxy,
    systemSettings.dataDir,
    syncToastMessages,
    reloadAfterSync,
  ]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const tasksById = useMemo(() => taskById(tasks), [tasks]);
  const tasksRank = useMemo(() => taskListRank(tasks), [tasks]);
  /** Tasks in the pomodoro, in the same order as the task list. */
  const pomodoroTasks = useMemo(
    () =>
      inTaskListOrder(
        pomodoroTaskIds
          .map((id) => tasksById.get(id))
          .filter((task): task is Task => task != null && !isTaskDeleted(task)),
        tasksRank,
      ),
    [pomodoroTaskIds, tasksById, tasksRank],
  );
  const pomodoroTitle = useMemo(() => {
    const [first] = pomodoroTasks;
    if (!first) return null;
    const title = formatTaskLineage(first, tasksById);
    return pomodoroTasks.length > 1
      ? t("pomodoro.manyTasksTitle", {
          title,
          count: pomodoroTasks.length,
          more: pomodoroTasks.length - 1,
        })
      : title;
  }, [pomodoroTasks, tasksById, t]);
  /**
   * The sidebar's current task: what the pomodoro is focusing on. While the
   * timer is idle and has no tasks, that is the selected task it would start.
   */
  const currentTaskTitle = useMemo(() => {
    if (pomodoroTitle) return pomodoroTitle;
    if (pomodoroTiming) return t("nav.noFocusTask");
    return selectedTask ? formatTaskLineage(selectedTask, tasksById) : null;
  }, [pomodoroTitle, pomodoroTiming, selectedTask, tasksById, t]);
  /** Tasks the task list marks as being in the pomodoro, while it runs or is paused. */
  const pomodoroFocusIds = useMemo(
    () => new Set(pomodoroTiming ? pomodoroTasks.map((task) => task.id) : []),
    [pomodoroTasks, pomodoroTiming],
  );

  const narrow = useNarrowViewport();
  const androidNarrow = narrow && isAndroidDevice();
  const navigationItems = useMemo(() => {
    if (!androidNarrow) return NAV_ITEMS;
    // The compact Android navigation has one slot for the statistics hub:
    // keep it where Gantt used to be and expose Gantt as an inner tab.
    return NAV_ITEMS
      .filter((item) => item.id !== "statistics")
      .map((item) => item.id === "gantt" ? { ...item, id: "statistics" as ViewId, label: "统计" } : item);
  }, [androidNarrow]);
  const sidebarCollapsed = !narrow && !sidebarOpen;

  const pomodoroTickRef = useRef(pomodoroTick);
  pomodoroTickRef.current = pomodoroTick;

  const handlePomodoroTick = useCallback((tick: PomodoroTick) => {
    setPomodoroTick(tick);
    setPomodoroTiming(tick.status !== "idle");
  }, []);

  const focusingTitle = pomodoroTiming ? pomodoroTitle : null;

  useEffect(() => {
    void syncPomodoroPresence(pomodoroTick, locale, pomodoroSettings, focusingTitle);
  }, [pomodoroTick, locale, pomodoroSettings, focusingTitle]);

  useEffect(() => {
    const flushPresence = () => {
      void syncPomodoroPresence(pomodoroTickRef.current, locale, pomodoroSettings, focusingTitle);
    };
    window.addEventListener("abyss-background", flushPresence);
    return () => window.removeEventListener("abyss-background", flushPresence);
  }, [locale, pomodoroSettings, focusingTitle]);

  useEffect(() => {
    return () => {
      void syncPomodoroPresence(null, locale, pomodoroSettings);
    };
  }, [locale]);

  /**
   * Selecting a task never changes what the pomodoro focuses on. Tasks join
   * it only when a focus is started for them: ▶, starting several picked
   * tasks, or Start on the pomodoro page (which offers the selected task
   * while the timer is idle and empty).
   */
  function handleSelectTask(id: string | null) {
    setSelectedTaskId(id);
  }

  function rememberView(id: ViewId) {
    setMountedViews((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }

  function rememberTaskPage(page: TasksSubPage) {
    setMountedTaskPages((prev) =>
      prev.has(page) ? prev : new Set(prev).add(page),
    );
  }

  /**
   * ▶ on a task, or several tasks picked together: they join the focus under
   * way, or a new focus starts for them.
   */
  function startPomodoroForTasks(taskIds: string[]) {
    const [first] = taskIds;
    if (!first) return;
    setSelectedTaskId(first);
    setActiveView("pomodoro");
    setPomodoroPlay((prev) => ({ token: (prev?.token ?? 0) + 1, taskIds }));
  }

  function startPomodoroForTask(taskId: string) {
    startPomodoroForTasks([taskId]);
  }

  function openPomodoro() {
    setActiveView("pomodoro");
  }

  function handleNavigate(id: ViewId) {
    setActiveView(id);
    rememberView(id);
    if (id === "statistics" && androidNarrow) setStatisticsTab("statistics");
    if (id === "tasks") {
      setTasksSubPage("active");
      rememberTaskPage("active");
    }
    if (id !== "pomodoro") setPomodoroFullscreen(false);
  }

  function handleTasksSubPage(page: TasksSubPage) {
    setTasksSubPage(page);
    rememberTaskPage(page);
  }

  function openRecurrenceTemplate(templateId: string) {
    setActiveView("tasks");
    setTasksSubPage("templates");
    rememberTaskPage("templates");
    setSelectedTaskId(templateId);
    setTemplateFocusId(templateId);
  }

  function handleSystemSettingsChange(next: SystemSettings) {
    setSystemSettings(next);
    publishSystemSettings(next);
  }

  function handleGanttActivityModeChange(mode: GanttActivityMode) {
    const next = { ...systemSettings, ganttActivityMode: mode };
    setSystemSettings(next);
    void persistSystemSettings(next).then(setSystemSettings).catch((err) => {
      setLoadError(String(err));
    });
  }

  async function handleDataPathChange(_nextDbPath: string) {
    try {
      const rows = await listTasks();
      setTasks(rows);
    } catch (err) {
      setLoadError(String(err));
    }
  }

  function handleToggleSidebar() {
    const nextOpen = !sidebarOpen;
    setSidebarOpen(nextOpen);
    if (!systemReady.current) return;
    setSystemSettings((prev) => {
      const next = { ...prev, sidebarCollapsed: !nextOpen };
      void persistSystemSettings(next).catch((err) => {
        setLoadError(String(err));
      });
      return next;
    });
  }

  useEffect(() => {
    if (!isAndroidDevice()) return;
    let lastBackAt = 0;
    let toastTimer = 0;
    const toast = document.createElement("div");
    toast.className = "android-exit-toast";
    toast.setAttribute("role", "status");
    document.body.appendChild(toast);

    function onBack(event: Event) {
      if (activeViewRef.current !== "pomodoro" || !pomodoroFullscreenRef.current) {
        return;
      }
      event.preventDefault();
      setPomodoroFullscreen(false);
    }

    window.__abyssHandleBack = () => {
      if (dismissTopAndroidPopup()) return "handled";
      const backEvent = new CustomEvent(ANDROID_BACK_EVENT, { cancelable: true });
      if (!window.dispatchEvent(backEvent)) return "handled";
      const now = Date.now();
      if (now - lastBackAt < 2000) return "exit";
      lastBackAt = now;
      toast.textContent = t("common.pressAgainToExit");
      toast.classList.add("is-visible");
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        toast.classList.remove("is-visible");
      }, 2000);
      return "handled";
    };
    window.addEventListener(ANDROID_BACK_EVENT, onBack);
    return () => {
      window.removeEventListener(ANDROID_BACK_EVENT, onBack);
      delete window.__abyssHandleBack;
      window.clearTimeout(toastTimer);
      toast.remove();
    };
  }, [t]);

  const immersivePomodoro =
    activeView === "pomodoro" && pomodoroFullscreen;
  const tasksTabs = (
    <TasksTabs activePage={tasksSubPage} onNavigate={handleTasksSubPage} />
  );

  return (
    <div
      className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}${
        immersivePomodoro ? " is-pomodoro-fullscreen" : ""
      }`}
    >
      {!immersivePomodoro && (
        <Sidebar
          items={navigationItems}
          activeView={activeView}
          onNavigate={handleNavigate}
          selectedTaskTitle={currentTaskTitle}
          onOpenSettings={() => setSettingsOpen(true)}
          onRequestCancelSync={() => setCancelSyncOpen(true)}
          onToggleSidebar={handleToggleSidebar}
          collapsed={sidebarCollapsed}
          pomodoroTick={pomodoroTick}
        />
      )}
      <main className={`main${immersivePomodoro ? " is-immersive" : ""}`}>
        {loadError && <p className="error-banner">{loadError}</p>}
        {mountedTaskPages.has("active") && (
          <ViewSlot active={activeView === "tasks" && tasksSubPage === "active"}>
            <TasksView
              tabs={tasksTabs}
              tasks={tasks}
              selectedTaskId={selectedTaskId}
              onSelectTask={handleSelectTask}
              onTasksChange={setTasks}
              onStartPomodoro={startPomodoroForTask}
              onStartPomodoroTasks={startPomodoroForTasks}
              pomodoroTaskIds={pomodoroFocusIds}
              pomodoroTick={pomodoroTick}
              onOpenPomodoro={openPomodoro}
              onOpenTemplate={openRecurrenceTemplate}
              categoryFilter={tasksCategoryFilter}
              onCategoryFilterChange={setTasksCategoryFilter}
              dataEpoch={dataEpoch}
              checkinCategoryId={systemSettings.checkinCategoryId}
            />
          </ViewSlot>
        )}
        {mountedTaskPages.has("upcoming") && (
          <ViewSlot
            active={activeView === "tasks" && tasksSubPage === "upcoming"}
          >
            <UpcomingTasksView
              tabs={tasksTabs}
              tasks={tasks}
              onTasksChange={setTasks}
              onOpenTemplate={openRecurrenceTemplate}
              categoryFilter={upcomingCategoryFilter}
              onCategoryFilterChange={setUpcomingCategoryFilter}
              dataEpoch={dataEpoch}
              checkinCategoryId={systemSettings.checkinCategoryId}
            />
          </ViewSlot>
        )}
        {mountedTaskPages.has("completed") && (
          <ViewSlot
            active={activeView === "tasks" && tasksSubPage === "completed"}
          >
            <CompletedTasksView
              tabs={tasksTabs}
              tasks={tasks}
              onTasksChange={setTasks}
              onOpenTemplate={openRecurrenceTemplate}
              categoryFilter={completedCategoryFilter}
              onCategoryFilterChange={setCompletedCategoryFilter}
              dataEpoch={dataEpoch}
              checkinCategoryId={systemSettings.checkinCategoryId}
            />
          </ViewSlot>
        )}
        {mountedTaskPages.has("deleted") && (
          <ViewSlot
            active={activeView === "tasks" && tasksSubPage === "deleted"}
          >
            <CompletedTasksView
              list="deleted"
              tabs={tasksTabs}
              tasks={tasks}
              onTasksChange={setTasks}
              onOpenTemplate={openRecurrenceTemplate}
              categoryFilter={deletedCategoryFilter}
              onCategoryFilterChange={setDeletedCategoryFilter}
              dataEpoch={dataEpoch}
              checkinCategoryId={systemSettings.checkinCategoryId}
            />
          </ViewSlot>
        )}
        {mountedTaskPages.has("templates") && (
          <ViewSlot
            active={activeView === "tasks" && tasksSubPage === "templates"}
          >
            <TasksView
              mode="templates"
              tabs={tasksTabs}
              tasks={tasks}
              selectedTaskId={selectedTaskId}
              onSelectTask={handleSelectTask}
              onTasksChange={setTasks}
              onStartPomodoro={startPomodoroForTask}
              onStartPomodoroTasks={startPomodoroForTasks}
              pomodoroTaskIds={pomodoroFocusIds}
              pomodoroTick={pomodoroTick}
              onOpenPomodoro={openPomodoro}
              focusTaskId={templateFocusId}
              categoryFilter={templatesCategoryFilter}
              onCategoryFilterChange={setTemplatesCategoryFilter}
              dataEpoch={dataEpoch}
              checkinCategoryId={systemSettings.checkinCategoryId}
            />
          </ViewSlot>
        )}
        {mountedViews.has("gantt") && (
          <ViewSlot active={activeView === "gantt"}>
            <GanttView
              tasks={tasks}
              selectedTaskId={selectedTaskId}
              onSelectTask={handleSelectTask}
              onStartPomodoro={startPomodoroForTask}
              weekStartsOn={systemSettings.weekStartsOn}
              activityMode={systemSettings.ganttActivityMode}
              onActivityModeChange={handleGanttActivityModeChange}
              categoryFilter={ganttCategoryFilter}
              onCategoryFilterChange={setGanttCategoryFilter}
              dataEpoch={dataEpoch}
            />
          </ViewSlot>
        )}
        {mountedViews.has("calendar") && (
          <ViewSlot active={activeView === "calendar"}>
            <CalendarView
              tasks={tasks}
              selectedTaskId={selectedTaskId}
              onSelectTask={handleSelectTask}
              onStartPomodoro={startPomodoroForTask}
              weekStartsOn={systemSettings.weekStartsOn}
              categoryFilter={calendarCategoryFilter}
              onCategoryFilterChange={setCalendarCategoryFilter}
              dataEpoch={dataEpoch}
            />
          </ViewSlot>
        )}
        {mountedViews.has("checkin") && (
          <ViewSlot active={activeView === "checkin"}>
            <CheckinView
              tasks={tasks}
              systemSettings={systemSettings}
              weekStartsOn={systemSettings.weekStartsOn}
              dataEpoch={dataEpoch}
              onTasksChange={setTasks}
            />
          </ViewSlot>
        )}
        {mountedViews.has("statistics") && (
          <ViewSlot active={activeView === "statistics"}>
            {androidNarrow ? (
              <div className="statistics-mobile-hub">
                <div className="statistics-tabs" role="tablist" aria-label={t("statistics.title")}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statisticsTab === "statistics"}
                    className={statisticsTab === "statistics" ? "is-active" : ""}
                    onClick={() => setStatisticsTab("statistics")}
                  >
                    {t("statistics.title")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statisticsTab === "gantt"}
                    className={statisticsTab === "gantt" ? "is-active" : ""}
                    onClick={() => setStatisticsTab("gantt")}
                  >
                    {t("gantt.title")}
                  </button>
                </div>
                {statisticsTab === "statistics" ? (
                  <StatisticsView
                    tasks={tasks}
                    systemSettings={systemSettings}
                    dataEpoch={dataEpoch}
                  />
                ) : (
                  <GanttView
                    tasks={tasks}
                    selectedTaskId={selectedTaskId}
                    onSelectTask={handleSelectTask}
                    onStartPomodoro={startPomodoroForTask}
                    weekStartsOn={systemSettings.weekStartsOn}
                    activityMode={systemSettings.ganttActivityMode}
                    onActivityModeChange={handleGanttActivityModeChange}
                    categoryFilter={ganttCategoryFilter}
                    onCategoryFilterChange={setGanttCategoryFilter}
                    dataEpoch={dataEpoch}
                  />
                )}
              </div>
            ) : (
              <StatisticsView
                tasks={tasks}
                systemSettings={systemSettings}
                dataEpoch={dataEpoch}
              />
            )}
          </ViewSlot>
        )}
        <div
          className={
            activeView === "pomodoro" ? "view-slot" : "view-slot is-hidden"
          }
          aria-hidden={activeView !== "pomodoro"}
          inert={activeView !== "pomodoro"}
        >
          <PomodoroView
            tasks={tasks}
            focusTaskIds={pomodoroTaskIds}
            onFocusTaskIdsChange={setPomodoroTaskIds}
            candidateTaskId={selectedTaskId}
            settings={pomodoroSettings}
            playRequest={pomodoroPlay}
            fullscreen={pomodoroFullscreen}
            onToggleFullscreen={() =>
              setPomodoroFullscreen((v) => !v)
            }
            onTimingChange={setPomodoroTiming}
            onTick={handlePomodoroTick}
            onTasksChange={setTasks}
            onTaskChange={(task) => {
              setTasks((prev) =>
                prev.map((row) => (row.id === task.id ? task : row)),
              );
            }}
            dataEpoch={dataEpoch}
            onSessionsChanged={() => {
              const gen = ++tasksLoadGen.current;
              void listTasks()
                .then((rows) => {
                  if (tasksLoadGen.current === gen) setTasks(rows);
                })
                .catch((err) => {
                  if (tasksLoadGen.current === gen) setLoadError(String(err));
                });
            }}
          />
        </div>
      </main>

      {cancelSyncOpen && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setCancelSyncOpen(false)}
        >
          <div
            ref={cancelSyncRef}
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-sync-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="cancel-sync-title">{t("nav.cancelSyncTitle")}</h2>
            <p>{t("nav.cancelSyncBody")}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="secondary-btn"
                onClick={() => setCancelSyncOpen(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="primary-btn"
                onClick={() => {
                  cancelActiveSync();
                  setCancelSyncOpen(false);
                }}
              >
                {t("common.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}

      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onPomodoroSettingsChange={setPomodoroSettings}
        onSystemSettingsChange={handleSystemSettingsChange}
        onDataPathChange={(path) => void handleDataPathChange(path)}
      />

    </div>
  );
}

export default function App() {
  return (
    <LocaleProvider>
      {isTrayCalendarWindow() ? <TrayCalendar /> : <MainApp />}
    </LocaleProvider>
  );
}
