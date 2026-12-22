import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Locale } from './i18n.js';

export type SessionTarget = { guildId: string; channelId: string };
type GuildConfiguration = SessionTarget & { timeZone: string; locale: Locale };
export type GuildSettings = GuildConfiguration & { autoDeleteMinutes: number };

export type SessionDraft = {
  gameId: string | null;
  gameName: string;
  heroUrl: string | null;
  organizerId: string;
  startsAt: number;
  endsAt?: number | null;
  playerLimit: number | null;
};

export type Session = SessionDraft & SessionTarget & { id: number; endsAt: number | null };
type SessionPostAction = Session & { messageId: string; showFallback: boolean; action: 'close' | 'delete' };
export type AttendanceStatus = 'going' | 'late' | 'maybe';
export type AttendanceAction = AttendanceStatus | 'leave';
export type Attendance = { userId: string; status: AttendanceStatus };

export const maxAutoDeleteMinutes = 2_147_483_647;
const sessionPostSchedule = `
  WITH posts AS (
    SELECT sessions.id, sessions.guildId, sessions.channelId, NULLIF(gameId, '') AS gameId, gameName, heroUrl,
           organizerId, startsAt, endsAt, playerLimit, messageId, showFallback, closed,
           CASE WHEN autoDeleteMinutes > 0 THEN COALESCE(endsAt, startsAt) + autoDeleteMinutes * 60000 END AS deleteAt
    FROM session_posts
    JOIN sessions ON sessions.id = session_posts.sessionId
    LEFT JOIN guild_settings ON guild_settings.guildId = sessions.guildId
    WHERE closed = 0 OR autoDeleteMinutes > 0
  ), scheduled AS (
    SELECT *, CASE WHEN closed = 0 THEN startsAt ELSE deleteAt END AS nextAt FROM posts
  )
`;

export class Sessions {
  private readonly db: DatabaseSync;

  constructor(path: string, legacyGuild?: GuildConfiguration) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;

        CREATE TABLE IF NOT EXISTS guild_settings (
          guildId TEXT PRIMARY KEY,
          channelId TEXT NOT NULL,
          timeZone TEXT NOT NULL,
          locale TEXT NOT NULL,
          autoDeleteMinutes INTEGER NOT NULL DEFAULT 0 CHECK (autoDeleteMinutes BETWEEN 0 AND ${maxAutoDeleteMinutes})
        ) STRICT;

        CREATE TABLE IF NOT EXISTS sessions (
          id INTEGER PRIMARY KEY,
          guildId TEXT NOT NULL,
          channelId TEXT NOT NULL,
          gameId TEXT NOT NULL,
          gameName TEXT NOT NULL,
          heroUrl TEXT,
          organizerId TEXT NOT NULL,
          startsAt INTEGER NOT NULL,
          endsAt INTEGER CHECK (endsAt > startsAt),
          playerLimit INTEGER CHECK (playerLimit >= 2)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS attendance (
          sessionId INTEGER NOT NULL REFERENCES sessions(id),
          userId TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('going', 'late', 'maybe')),
          PRIMARY KEY (sessionId, userId)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS session_posts (
          sessionId INTEGER PRIMARY KEY REFERENCES sessions(id),
          messageId TEXT NOT NULL,
          showFallback INTEGER NOT NULL CHECK (showFallback IN (0, 1)),
          closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1))
        ) STRICT;
      `);
      const settingsColumns = this.db.prepare('PRAGMA table_info(guild_settings)').all();
      if (!settingsColumns.some((column) => column.name === 'autoDeleteMinutes')) {
        this.db.exec(`ALTER TABLE guild_settings ADD COLUMN
          autoDeleteMinutes INTEGER NOT NULL DEFAULT 0 CHECK (autoDeleteMinutes BETWEEN 0 AND ${maxAutoDeleteMinutes})`);
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pending_session_closures'").get()) {
        this.db.exec(`
          INSERT INTO session_posts (sessionId, messageId, showFallback)
          SELECT sessionId, messageId, showFallback FROM pending_session_closures;
          DROP TABLE pending_session_closures;
        `);
      }
      const columns = this.db.prepare('PRAGMA table_info(sessions)').all();
      for (const name of ['heroUrl', 'guildId', 'channelId']) {
        if (!columns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} TEXT`);
      }
      if (!columns.some((column) => column.name === 'endsAt')) {
        this.db.exec('ALTER TABLE sessions ADD COLUMN endsAt INTEGER CHECK (endsAt > startsAt)');
      }
      if (legacyGuild) {
        this.db.prepare(`
          INSERT INTO guild_settings (guildId, channelId, timeZone, locale) VALUES (?, ?, ?, ?)
          ON CONFLICT (guildId) DO NOTHING
        `).run(legacyGuild.guildId, legacyGuild.channelId, legacyGuild.timeZone, legacyGuild.locale);
        this.db.prepare(`
          UPDATE sessions SET guildId = ?, channelId = ? WHERE guildId IS NULL OR channelId IS NULL
        `).run(legacyGuild.guildId, legacyGuild.channelId);
      } else if (this.db.prepare('SELECT 1 FROM sessions WHERE guildId IS NULL OR channelId IS NULL LIMIT 1').get()) {
        throw new Error('Set DISCORD_GUILD_ID and DISCORD_CHANNEL_ID to migrate the existing single-server database.');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  guildSettings(guildId: string): GuildSettings | undefined {
    const settings = this.db.prepare(`
      SELECT guildId, channelId, timeZone, locale, autoDeleteMinutes FROM guild_settings WHERE guildId = ?
    `).get(guildId) as GuildSettings | undefined;
    return settings && { ...settings };
  }

  saveGuildSettings({
    guildId, channelId, timeZone, locale, autoDeleteMinutes,
  }: GuildConfiguration & { autoDeleteMinutes?: number }): GuildSettings {
    return this.db.prepare(`
      INSERT INTO guild_settings (guildId, channelId, timeZone, locale, autoDeleteMinutes)
      VALUES (?, ?, ?, ?, COALESCE(?5, 0))
      ON CONFLICT (guildId) DO UPDATE SET channelId = excluded.channelId, timeZone = excluded.timeZone, locale = excluded.locale,
        autoDeleteMinutes = COALESCE(?5, guild_settings.autoDeleteMinutes)
      RETURNING guildId, channelId, timeZone, locale, autoDeleteMinutes
    `).get(guildId, channelId, timeZone, locale, autoDeleteMinutes ?? null) as GuildSettings;
  }

  create(draft: SessionDraft, { guildId, channelId }: SessionTarget): Session {
    const endsAt = draft.endsAt ?? null;
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO sessions (guildId, channelId, gameId, gameName, heroUrl, organizerId, startsAt, endsAt, playerLimit)
        VALUES (?, ?, COALESCE(?, ''), ?, ?, ?, ?, ?, ?)
      `).run(guildId, channelId, draft.gameId, draft.gameName, draft.heroUrl, draft.organizerId, draft.startsAt, endsAt, draft.playerLimit);
      const id = Number(inserted.lastInsertRowid);
      this.db.prepare(`INSERT INTO attendance (sessionId, userId, status) VALUES (?, ?, 'going')`).run(id, draft.organizerId);
      return { id, guildId, channelId, ...draft, endsAt };
    });
  }

  get(id: number, { guildId, channelId }: SessionTarget): Session | undefined {
    const session = this.db.prepare(`
      SELECT id, guildId, channelId, NULLIF(gameId, '') AS gameId, gameName, heroUrl, organizerId, startsAt, endsAt, playerLimit
      FROM sessions WHERE id = ? AND guildId = ? AND channelId = ?
    `).get(id, guildId, channelId) as Session | undefined;
    return session && { ...session };
  }

  attendance(id: number): Attendance[] {
    const attendance = this.db.prepare(`
      SELECT userId, status FROM attendance WHERE sessionId = ? ORDER BY userId
    `).all(id) as Attendance[];
    return attendance.map((response) => ({ ...response }));
  }

  trackSessionPost(sessionId: number, messageId: string, showFallback: boolean, closed = false): boolean {
    const result = this.db.prepare(`
      INSERT INTO session_posts (sessionId, messageId, showFallback, closed) VALUES (?, ?, ?, ?)
      ON CONFLICT (sessionId) DO UPDATE SET closed = 1 WHERE session_posts.closed = 0 AND excluded.closed = 1
    `).run(sessionId, messageId, Number(showFallback), Number(closed));
    return result.changes > 0;
  }

  nextSessionPostAction(): number | null {
    const next = this.db.prepare(`${sessionPostSchedule}
      SELECT MIN(nextAt) AS nextAt FROM scheduled
    `).get() as { nextAt: number | null };
    return next.nextAt;
  }

  dueSessionPostActions(now: number): SessionPostAction[] {
    const posts = this.db.prepare(`${sessionPostSchedule}
      SELECT id, guildId, channelId, gameId, gameName, heroUrl, organizerId, startsAt, endsAt, playerLimit,
             messageId, showFallback,
             CASE WHEN deleteAt <= ?1 THEN 'delete' ELSE 'close' END AS action
      FROM scheduled WHERE nextAt <= ?1 ORDER BY nextAt
    `).all(now) as (Omit<SessionPostAction, 'showFallback'> & { showFallback: number })[];
    return posts.map((post) => ({ ...post, showFallback: Boolean(post.showFallback) }));
  }

  isSessionPostDeletionDue(sessionId: number, now: number): boolean {
    return Boolean(this.db.prepare(`${sessionPostSchedule}
      SELECT 1 FROM posts WHERE id = ? AND deleteAt <= ?
    `).get(sessionId, now));
  }

  finishSessionClosure(sessionId: number): void {
    this.db.prepare('UPDATE session_posts SET closed = 1 WHERE sessionId = ?').run(sessionId);
  }

  forgetSessionPost(sessionId: number): void {
    this.db.prepare('DELETE FROM session_posts WHERE sessionId = ?').run(sessionId);
  }

  changeAttendance(id: number, target: SessionTarget, userId: string, action: AttendanceAction, now: number) {
    return this.transaction(() => this.applyAttendanceChange(id, target, userId, action, now));
  }

  close(): void {
    this.db.close();
  }

  private transaction<Result>(apply: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = apply();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private applyAttendanceChange(id: number, target: SessionTarget, userId: string, action: AttendanceAction, now: number) {
    const session = this.get(id, target);
    if (!session) return 'missing';
    if (session.startsAt <= now) return 'closed';

    if (action === 'leave') {
      this.db.prepare('DELETE FROM attendance WHERE sessionId = ? AND userId = ?').run(id, userId);
      return { session };
    }

    if (session.playerLimit !== null && action !== 'maybe') {
      const occupied = this.db.prepare(`
        SELECT COUNT(*) AS count FROM attendance
        WHERE sessionId = ? AND userId != ? AND status IN ('going', 'late')
      `).get(id, userId) as { count: number };
      if (occupied.count >= session.playerLimit) return 'full';
    }

    this.db.prepare(`
      INSERT INTO attendance (sessionId, userId, status) VALUES (?, ?, ?)
      ON CONFLICT (sessionId, userId) DO UPDATE SET status = excluded.status
    `).run(id, userId, action);
    return { session };
  }
}
