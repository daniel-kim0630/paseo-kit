import { usePaseo, useRpc, type PluginAgentPanelProps, type PluginTheme } from "@getpaseo/plugin";
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type TextStyle } from "react-native";
import { openLinkRpc } from "../../contracts.shared";
import {
  MAX_TURNS,
  readEditsRpc,
  type Changes,
  type EditsReport,
  type FileChange,
  type TurnChanges,
} from "../../edits.shared";
import { EditsFeed, type FeedState } from "./feed";
import { watchVisibility } from "./web";

const TURNS = 20;

interface Palette {
  text: string;
  muted: string;
  accent: string;
  card: string;
  line: string;
  added: string;
  removed: string;
}

/** Paseo 0.5 and 0.6 pass six colors only; the rest gets values that work on light and dark. */
function paletteOf({ colors }: PluginTheme): Palette {
  const known: Partial<PluginTheme["colors"]> = colors;
  return {
    text: colors.foreground,
    muted: colors.foregroundMuted,
    accent: colors.accent,
    card: known.surface1 ?? "rgba(128,128,128,0.12)",
    line: known.border ?? "rgba(128,128,128,0.28)",
    added: known.statusSuccess ?? "#22a06b",
    removed: colors.statusDanger,
  };
}

function Label({
  color,
  size = 13,
  bold = false,
  lines,
  style,
  children,
}: {
  color: string;
  size?: number;
  bold?: boolean;
  lines?: number;
  style?: TextStyle;
  children: ReactNode;
}) {
  return (
    <Text
      numberOfLines={lines}
      style={[
        { color, fontSize: size, fontWeight: bold ? "600" : "400", fontVariant: ["tabular-nums"] },
        style,
      ]}
    >
      {children}
    </Text>
  );
}

function TextButton({
  palette,
  title,
  onPress,
}: {
  palette: Palette;
  title: string;
  onPress(): void;
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress}>
      <Label color={palette.accent}>{title}</Label>
    </Pressable>
  );
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function LineCounts({ palette, changes }: { palette: Palette; changes: Changes | FileChange }) {
  const about = changes.approximate ? "~" : "";
  return (
    <View style={{ flexDirection: "row", gap: 6 }}>
      <Label color={palette.added} size={12}>
        {`${about}+${changes.added}`}
      </Label>
      <Label color={palette.removed} size={12}>
        {`−${changes.removed}`}
      </Label>
    </View>
  );
}

const FileRow = memo(function FileRow({
  palette,
  file,
  onReveal,
}: {
  palette: Palette;
  file: FileChange;
  onReveal: ((path: string) => void) | null;
}) {
  const nameAt = Math.max(file.label.lastIndexOf("/"), file.label.lastIndexOf("\\")) + 1;
  const canReveal = onReveal !== null && file.kind !== "deleted";
  return (
    <Pressable
      accessibilityRole={canReveal ? "button" : undefined}
      accessibilityLabel={`${file.label}, ${file.kind}, ${file.added} added, ${file.removed} removed`}
      disabled={!canReveal}
      onPress={() => onReveal?.(file.path)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 3 }}
    >
      <View style={{ flex: 1, flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Label
          color={palette.text}
          lines={1}
          style={{
            flexShrink: 0,
            maxWidth: "70%",
            textDecorationLine: file.kind === "deleted" ? "line-through" : "none",
          }}
        >
          {file.label.slice(nameAt)}
        </Label>
        <Label color={palette.muted} size={11} lines={1} style={{ flex: 1 }}>
          {file.label.slice(0, nameAt)}
        </Label>
      </View>
      {file.kind === "edited" ? null : (
        <Label color={file.kind === "new" ? palette.added : palette.removed} size={11}>
          {file.kind}
        </Label>
      )}
      <LineCounts palette={palette} changes={file} />
    </Pressable>
  );
});

function Files({
  palette,
  changes,
  onReveal,
}: {
  palette: Palette;
  changes: Changes;
  onReveal: ((path: string) => void) | null;
}) {
  const hidden = changes.fileCount - changes.files.length;
  return (
    <View>
      {changes.files.map((file) => (
        <FileRow key={file.path} palette={palette} file={file} onReveal={onReveal} />
      ))}
      {changes.fileCount === 0 ? (
        <Label color={palette.muted}>No files edited.</Label>
      ) : null}
      {hidden > 0 ? (
        <Label color={palette.muted} size={12}>{`and ${plural(hidden, "more file")}`}</Label>
      ) : null}
    </View>
  );
}

function timeOf(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

const card = (palette: Palette) => ({
  backgroundColor: palette.card,
  borderColor: palette.line,
  borderWidth: 1,
  borderRadius: 10,
  paddingHorizontal: 12,
  paddingVertical: 10,
  gap: 6,
});

function TurnCard({
  palette,
  turn,
  note,
  isOpen,
  onToggle,
  onReveal,
}: {
  palette: Palette;
  turn: TurnChanges;
  note: string | null;
  isOpen: boolean;
  onToggle(id: string): void;
  onReveal: ((path: string) => void) | null;
}) {
  const about = [note, turn.at === null ? null : timeOf(turn.at), plural(turn.fileCount, "file")];
  return (
    <View style={card(palette)}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        onPress={() => onToggle(turn.id)}
        style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <Label color={palette.muted} size={15}>
          {isOpen ? "▾" : "▸"}
        </Label>
        <View style={{ flex: 1 }}>
          <Label color={palette.text} bold lines={1}>
            {turn.title || "Untitled message"}
          </Label>
          <Label color={palette.muted} size={11} lines={1}>
            {about.filter(Boolean).join(" · ")}
          </Label>
        </View>
        <LineCounts palette={palette} changes={turn} />
      </Pressable>
      {isOpen ? <Files palette={palette} changes={turn} onReveal={onReveal} /> : null}
    </View>
  );
}

function noteOf({ source, session }: EditsReport): string {
  const parts = [
    "Adds up every edit made with the agent's file tools. Files changed by a command, such as a script or git, are not included.",
  ];
  if (source === "chat") {
    parts.push("Counted from the chat, because this agent has no log that can be read here.");
  }
  if (session.approximate) parts.push("~ marks an estimate.");
  return parts.join(" ");
}

export function EditsPanel({ theme, agentId, layout }: PluginAgentPanelProps) {
  const palette = paletteOf(theme);
  const paseo = usePaseo();
  const readEdits = useRpc(readEditsRpc);
  const openLink = useRpc(openLinkRpc);
  const calls = useRef({ readEdits, openLink });
  calls.current = { readEdits, openLink };
  const root = useRef<View>(null);
  const feed = useRef<EditsFeed | null>(null);
  const [{ report, error, isRunning }, setState] = useState<FeedState>({
    report: null,
    error: null,
    isRunning: false,
  });
  const [view, setView] = useState<"turns" | "files">("turns");
  const [turns, setTurns] = useState(TURNS);
  /** Turns opened or closed by hand; otherwise only the latest is open. */
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const started = new EditsFeed(
      {
        agentId,
        agents: paseo.agents,
        read: (input) => calls.current.readEdits(input),
        onChange: setState,
      },
      TURNS,
    );
    feed.current = started;
    const stopWatching = watchVisibility(root.current, (isVisible) =>
      started.setVisible(isVisible),
    );
    return () => {
      stopWatching();
      started.stop();
      feed.current = null;
      setState({ report: null, error: null, isRunning: false });
      setTurns(TURNS);
      setToggled({});
      setProblem(null);
    };
  }, [paseo, agentId]);

  const reveal = useCallback((path: string) => {
    setProblem(null);
    calls.current.openLink({ href: encodeURIComponent(path), action: "reveal" }).then(
      ({ status, message }) => {
        if (status === "done") return;
        if (status === "missing") setProblem(`File not found: ${path}`);
        else setProblem(message ?? "The daemon must run on Windows or macOS to show files.");
      },
      (failure: unknown) =>
        setProblem(failure instanceof Error ? failure.message : String(failure)),
    );
  }, []);
  // The file manager opens on the computer of the daemon.
  const onReveal = layout.platform === "web" ? reveal : null;

  const latest = report?.turns[0]?.id;
  const isOpen = (id: string) => toggled[id] ?? id === latest;
  const showOlder = () => {
    const next = Math.min(MAX_TURNS, turns + 4 * TURNS);
    if (next === turns) return;
    feed.current?.showTurns(next);
    setTurns(next);
  };

  return (
    <View ref={root} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
        {error || problem ? <Label color={palette.removed}>{error ?? problem}</Label> : null}
        {!report && !error ? <Label color={palette.muted}>Reading the session…</Label> : null}
        {report ? (
          <>
            <View style={card(palette)}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Label color={palette.text} bold style={{ flex: 1 }}>
                  {`Whole session · ${plural(report.session.fileCount, "file")}`}
                </Label>
                <LineCounts palette={palette} changes={report.session} />
              </View>
              <View style={{ flexDirection: "row", gap: 14 }}>
                <TextButton
                  palette={palette}
                  title={view === "turns" ? "Show all files" : "Show turns"}
                  onPress={() => setView(view === "turns" ? "files" : "turns")}
                />
                <TextButton
                  palette={palette}
                  title="Refresh"
                  onPress={() => feed.current?.refresh()}
                />
              </View>
              {view === "files" ? (
                <Files palette={palette} changes={report.session} onReveal={onReveal} />
              ) : null}
            </View>
            {view === "turns"
              ? report.turns.map((turn) => (
                  <TurnCard
                    key={turn.id}
                    palette={palette}
                    turn={turn}
                    note={turn.id !== latest ? null : isRunning ? "Running now" : "Latest turn"}
                    isOpen={isOpen(turn.id)}
                    onToggle={(id) => setToggled({ ...toggled, [id]: !isOpen(id) })}
                    onReveal={onReveal}
                  />
                ))
              : null}
            {view === "turns" && report.olderTurns > 0 && turns < MAX_TURNS ? (
              <TextButton
                palette={palette}
                title={`Show older turns (${report.olderTurns})`}
                onPress={showOlder}
              />
            ) : view === "turns" && report.olderTurns > 0 ? (
              <Label color={palette.muted} size={11}>
                {`Showing the latest ${MAX_TURNS} turns (${report.olderTurns} older turns are still included in Whole session).`}
              </Label>
            ) : null}
            <Label color={palette.muted} size={11}>
              {noteOf(report)}
            </Label>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
