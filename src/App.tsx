import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertsPane } from "./components/AlertsPane";
import { BoardSwitcher } from "./components/BoardSwitcher";
import { BoardView } from "./components/BoardView";
import { SettingsView, type SettingsTab } from "./components/SettingsView";
import { TvStage } from "./components/TvStage";
import { AuthScreen } from "./components/AuthScreen";
import { AlertsProvider } from "./lib/alerts";
import { authLogout, loadAuthSession } from "./lib/auth";
import { AUTH_IN_APP } from "./lib/authFeature";
import {
  applyDisplayWall,
  listCastScreens,
  onCastSession,
  readCastSession,
  readCastView,
  type CastScreen,
  type CastSession,
} from "./lib/cast";
import { applyDisplayPrefs, readDisplayPrefs, useBoardScreens } from "./lib/display";
import { useDataFullscreen } from "./lib/fullscreen";
import { spanRows, splitPanels } from "./lib/span";
import { syncAiMemory } from "./lib/aiMemory";
import { syncBoard } from "./lib/sync";
import {
  createBoard,
  loadAppState,
  saveBoardLayout,
  setActiveBoard,
  setEditMode,
} from "./lib/api";
import { ensureWebUnlock, isPiWebBuild } from "./lib/webUnlock";
import { UpdatesProvider, useUpdates } from "./components/UpdatesPanel";
import { SourceRefreshProvider } from "./lib/sourceRefresh";
import type { AppState, AuthSession, ConfigPaths, GridItem } from "./types";

export default function App() {
  const view = readCastView();
  if (view.tv || view.span) {
    return (
      <SourceRefreshProvider>
        <TvStage
          preview={view.preview}
          screenId={view.screenId}
          wall={view.span ? "display" : view.screenId ? "television" : null}
        />
      </SourceRefreshProvider>
    );
  }
  return (
    <SourceRefreshProvider>
      <UpdatesProvider>
        <AppShell />
      </UpdatesProvider>
    </SourceRefreshProvider>
  );
}

function AppShell() {
  const [state, setState] = useState<AppState | null>(null);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [paths, setPaths] = useState<ConfigPaths | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>();
  const [castSession, setCastSession] = useState<CastSession | null>(null);
  const [monitors, setMonitors] = useState<CastScreen[]>([]);
  const screenIds = useBoardScreens();
  const [error, setError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const syncedFor = useRef<string | null>(null);
  const [width, setWidth] = useState(1200);
  const stageRef = useRef<HTMLDivElement>(null);
  const boardMainRef = useRef<HTMLDivElement>(null);
  const saveTimer = useRef<number | null>(null);

  useEffect(() => {
    void applyDisplayPrefs(readDisplayPrefs()).catch(() => undefined);
    if (readDisplayPrefs().screens.length >= 2) {
      void applyDisplayWall(readDisplayPrefs().screens).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      void listCastScreens()
        .then((list) => {
          if (cancelled) return;
          setMonitors((current) => (sameMonitors(current, list) ? current : list));
        })
        .catch(() => undefined);
    };
    pull();
    const timer = window.setInterval(pull, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [screenIds]);

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      void readCastSession()
        .then((session) => {
          if (!cancelled) setCastSession(session);
        })
        .catch(() => undefined);
    };
    pull();
    const timer = window.setInterval(pull, 2000);
    const stop = onCastSession((session) => {
      if (!cancelled) setCastSession(session);
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      stop();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await loadAppState();
        const auth = AUTH_IN_APP ? await loadAuthSession() : null;
        if (cancelled) return;
        setState(result.state);
        setPaths(result.paths);
        setSession(auth);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!AUTH_IN_APP || !session?.signedIn || !session.user) {
      syncedFor.current = null;
      return;
    }
    const userId = session.user.id;
    if (syncedFor.current === userId) return;
    let cancelled = false;
    void syncAiMemory().catch(() => undefined);
    void syncBoard()
      .then((result) => {
        if (cancelled) return;
        syncedFor.current = userId;
        if (result.restored) {
          setState(result.state);
          setSyncNote(
            result.message ??
              "Restored your boards and sources from this account. API keys stay on this computer.",
          );
        } else if (result.message) {
          setError(result.message);
        } else {
          setSyncNote(null);
        }
      })
      .catch(() => {
        if (!cancelled) syncedFor.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [session?.signedIn, session?.user?.id]);

  useEffect(() => {
    const el = boardMainRef.current ?? stageRef.current;
    if (!el) return;
    const update = () => setWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (AUTH_IN_APP && state?.auth.enabled && session && !session.signedIn) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        void toggleEdit();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === ",") {
        e.preventDefault();
        void openSettings();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, session]);

  const updates = useUpdates();
  const { enterFullscreen } = useDataFullscreen(() => {
    setSettingsOpen(false);
    setSettingsTab(undefined);
    updates.close();
  });

  const activeBoard = useMemo(
    () => state?.boards.find((b) => b.id === state.activeBoardId) ?? state?.boards[0],
    [state],
  );
  const wallMonitors = monitors.filter((screen) => screenIds.includes(screen.id));
  const currentMonitor = monitors.find((screen) => screen.current);
  const wall =
    state && activeBoard && wallMonitors.length >= 2
      ? splitPanels(
          activeBoard.panels.map((panel) => panel.layout),
          wallMonitors,
          state.layout.cols,
          spanRows(activeBoard.panels.map((panel) => panel.layout)),
        )
      : null;
  const showSlice = Boolean(
    wall && currentMonitor && screenIds.includes(currentMonitor.id) && state && !state.editMode,
  );
  const placed = showSlice
    ? (wall?.panels.find((entry) => entry.id === currentMonitor?.id)?.items ?? [])
    : null;
  const gridCols = showSlice
    ? wall?.slices.find((entry) => entry.id === currentMonitor?.id)?.colCount
    : undefined;

  const toggleEdit = useCallback(async () => {
    if (!state) return;
    if (!state.editMode) {
      const ok = await ensureWebUnlock("Changing the view layout needs the admin password.");
      if (!ok) return;
    }
    const next = await setEditMode(!state.editMode);
    setState(next);
  }, [state]);

  const openSettings = useCallback(async (tab?: SettingsTab) => {
    const ok = await ensureWebUnlock("Settings need the admin password.");
    if (!ok) return;
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const onLayoutChange = useCallback(
    (items: GridItem[]) => {
      if (!state || !activeBoard) return;
      setState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          boards: prev.boards.map((board) =>
            board.id !== activeBoard.id
              ? board
              : {
                  ...board,
                  panels: board.panels.map((panel) => {
                    const layout = items.find((i) => i.i === panel.id);
                    return layout ? { ...panel, layout } : panel;
                  }),
                },
          ),
        };
      });
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        void saveBoardLayout(activeBoard.id, items).catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        });
      }, 250);
    },
    [state, activeBoard],
  );

  if (error && !state) {
    return (
      <div className="app-shell">
        <div className="empty-board">
          <div>
            <h1>Failed to load</h1>
            <p>{error}</p>
          </div>
        </div>
      </div>
    );
  }

  if (!state || !paths || !activeBoard || (AUTH_IN_APP && !session)) {
    return (
      <div className="app-shell">
        <div className="empty-board">
          <div>
            <h1>Command Center</h1>
            <p>Loading…</p>
          </div>
        </div>
      </div>
    );
  }

  if (AUTH_IN_APP && session && state.auth.enabled && !session.signedIn) {
    return (
      <AuthScreen
        settings={state.auth}
        session={session}
        onSession={setSession}
        onState={setState}
      />
    );
  }

  return (
    <AlertsProvider>
      <div className="app-shell">
        <header className="chrome">
          <div className="brand">
            Command <span>Center</span>
          </div>
          <BoardSwitcher
            boards={state.boards}
            activeBoardId={activeBoard.id}
            onSelect={(id) => {
              void setActiveBoard(id).then(setState);
            }}
            onCreate={() => {
              void (async () => {
                const ok = await ensureWebUnlock("Creating a board needs the admin password.");
                if (!ok) return;
                const title = window.prompt("New board name", "Ops");
                if (!title?.trim()) return;
                void createBoard(title.trim()).then(setState);
              })();
            }}
          />
          <div className="chrome-spacer" />
          {AUTH_IN_APP && session?.signedIn && session.user ? (
            <div className="chrome-user" title={session.offline ? "Signed in offline" : "Signed in"}>
              {session.user.username}
              {session.offline ? <span className="badge">offline</span> : null}
            </div>
          ) : null}
          <div className="chrome-meta" title={paths.root}>
            {isPiWebBuild() ? "pi-web · " : paths.overrideActive ? "portable · " : ""}
            {paths.root}
          </div>
          <button
            type="button"
            className={`btn${state.editMode ? " active" : ""}`}
            onClick={() => void toggleEdit()}
            title="Toggle edit layout (Ctrl/Cmd+E)"
          >
            {state.editMode ? "Editing layout" : "Edit layout"}
          </button>
          <UpdateButton />
          {castSession ? (
            <button
              type="button"
              className="btn active"
              onClick={() => void openSettings("television")}
              title={
                castSession.split && castSession.split.length > 1
                  ? castSession.split
                      .map((screen) => `${screen.name} ${screen.width} × ${screen.height}`)
                      .join(" · ")
                  : `${castSession.targetName} · ${castSession.width} × ${castSession.height}`
              }
            >
              On the TV
            </button>
          ) : null}
          {screenIds.length >= 2 ? (
            <button
              type="button"
              className="btn active"
              onClick={() => void openSettings("display")}
              title="The board is split across these screens. Setup stays on this computer."
            >
              Across screens
            </button>
          ) : null}
          <button
            type="button"
            className="btn"
            onClick={enterFullscreen}
            title="Show only the board, with no window frame, on each screen this program is using. Escape brings this window back."
          >
            Full screen
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void openSettings()}
            title="Settings (Ctrl/Cmd+,)"
          >
            Settings
          </button>
          {AUTH_IN_APP && session?.signedIn ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                void authLogout().then(setSession).catch((err) => {
                  setError(err instanceof Error ? err.message : String(err));
                });
              }}
            >
              Sign out
            </button>
          ) : null}
        </header>

        <main className="main-stage" ref={stageRef}>
          {error ? (
            <div className="alert error" role="alert" style={{ margin: 12 }}>
              {error}
            </div>
          ) : null}
          {syncNote ? (
            <div className="alert ok" role="status" style={{ margin: 12 }}>
              {syncNote}{" "}
              <button type="button" className="btn btn-ghost" onClick={() => setSyncNote(null)}>
                Dismiss
              </button>
            </div>
          ) : null}
          <div className="board-with-alerts">
            <div className="board-with-alerts-main" ref={boardMainRef}>
              <BoardView
                state={state}
                board={activeBoard}
                width={width}
                placed={placed}
                gridCols={gridCols}
                wallEditing={Boolean(wall && state.editMode)}
                onOpenSettings={() => {
                  void openSettings();
                }}
                onLayoutChange={onLayoutChange}
              />
            </div>
            <AlertsPane />
          </div>
          {settingsOpen ? (
            <SettingsView
              state={state}
              paths={paths}
              session={session}
              initialTab={settingsTab}
              onClose={() => {
                setSettingsOpen(false);
                setSettingsTab(undefined);
              }}
              onState={setState}
              onSession={setSession}
            />
          ) : null}
        </main>
      </div>
    </AlertsProvider>
  );
}

function sameMonitors(left: CastScreen[], right: CastScreen[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((screen, index) => {
    const other = right[index];
    return (
      screen.id === other.id &&
      screen.current === other.current &&
      screen.sharp === other.sharp &&
      screen.x === other.x &&
      screen.y === other.y &&
      screen.width === other.width &&
      screen.height === other.height
    );
  });
}

function UpdateButton() {
  const updates = useUpdates();
  return (
    <button
      type="button"
      className={`btn${updates.hasUpdate ? " active" : ""}`}
      onClick={() => updates.openUpdates()}
      title="Check for updates"
    >
      Check for updates
      {updates.hasUpdate ? <span className="badge">new</span> : null}
    </button>
  );
}
