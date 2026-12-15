/**
 * Phase 174 (TPLAY-V26-01/06): the timeline player row — Step back, Play/Pause, Step forward, Mode, Speed.
 *
 * Presentational only; state + playback live in useTimelinePlayer. Reuses existing global.css classes:
 * `ds-actions` (equal-height centred row), `btn-primary btn-sm` + `ghost-sm` (canonical action pair),
 * `ds-select`. Buttons are icon-only with aria-label + title; focus rings are the browser's :focus-visible
 * outline (neither class suppresses it). Rendered above the chart in both orientations.
 */

import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faBackwardStep, faForwardStep, faPause, faPlay } from "@fortawesome/free-solid-svg-icons";
import { PLAYER_MODES, PLAYER_SPEEDS_S, type PlayerMode } from "../../lib/timelinePlayer";
import type { TimelinePlayer } from "../../hooks/useTimelinePlayer";

export function TimelinePlayerControls({ player }: { player: TimelinePlayer }): JSX.Element {
  const playLabel = player.playing ? "Pause" : "Play";
  return (
    <div
      className="ds-actions"
      role="toolbar"
      aria-label="Timeline player"
      data-testid="timeline-player"
      style={{ padding: "2px 6px", flexWrap: "wrap", cursor: "default" }}
    >
      <button
        type="button"
        className="ghost-sm"
        aria-label="Step back"
        title="Step back one bucket"
        disabled={!player.canStepBack}
        onClick={player.stepBack}
      >
        <FontAwesomeIcon icon={faBackwardStep} />
      </button>
      <button
        type="button"
        className="btn-primary btn-sm"
        aria-label={playLabel}
        title={player.playing ? "Pause (keeps the current frame)" : "Play through the timeline"}
        disabled={!player.playing && !player.canPlay}
        onClick={player.playing ? player.pause : player.play}
      >
        <FontAwesomeIcon icon={player.playing ? faPause : faPlay} />
      </button>
      <button
        type="button"
        className="ghost-sm"
        aria-label="Step forward"
        title="Step forward one bucket"
        disabled={!player.canStepForward}
        onClick={player.stepForward}
      >
        <FontAwesomeIcon icon={faForwardStep} />
      </button>
      <select
        className="ds-select"
        aria-label="Playback mode"
        title="Sliding: a fixed-width window moves along. Cumulative: the window grows from the first bucket."
        value={player.mode}
        onChange={(e) => player.setMode(e.target.value as PlayerMode)}
      >
        {PLAYER_MODES.map((m) => (
          <option key={m.value} value={m.value}>{m.label}</option>
        ))}
      </select>
      <select
        className="ds-select"
        aria-label="Frame hold time"
        title="How long each frame stays on screen once the dashboard has caught up"
        value={String(player.speedS)}
        onChange={(e) => player.setSpeedS(Number(e.target.value))}
      >
        {PLAYER_SPEEDS_S.map((s) => (
          <option key={s} value={String(s)}>{s} s</option>
        ))}
      </select>
    </div>
  );
}
